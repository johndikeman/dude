//! real tauri command layer for the packaged desktop app.
//!
//! the UI never talks to the reviewer or bridge directly (except the quick
//! NDJSON stream, which is CORS-enabled on the bridge). these commands keep
//! auth server-side, centralise timeouts, and survive webview CORS rules.

use crate::reviewer::{api_url, auth_header, map_session_payload};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::State;

// sessions/overview are ~1MB json. the old 4s total timeout was enough to
// time out over a slow tailscale path even though the endpoint was healthy;
// it also made the health probe report reviewer=false. give the transfer room.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// native-tls/openssl picks its CA bundle at build time. the prebuilt arx is
/// compiled on ubuntu (where the default is `/etc/ssl/certs/ca-certificates.crt`),
/// but nixos ships `/etc/ssl/certs/ca-bundle.crt`. without this the app fails
/// with `unable to get local issuer certificate` on the lappie while curl on
/// the same host works. point openssl at a real bundle before building the client.
fn ensure_system_ca_bundle() {
    let existing = |key: &str| {
        std::env::var_os(key)
            .map(|value| Path::new(&value).is_file())
            .unwrap_or(false)
    };
    if existing("SSL_CERT_FILE") {
        return;
    }
    const CANDIDATES: &[&str] = &[
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/ssl/certs/ca-bundle.crt",
        "/etc/ssl/cert.pem",
        "/etc/pki/tls/certs/ca-bundle.crt",
    ];
    let path = CANDIDATES
        .iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
        .or_else(find_store_ca_bundle);
    if let Some(path) = path {
        std::env::set_var("SSL_CERT_FILE", &path);
        std::env::set_var("NIX_SSL_CERT_FILE", &path);
        crate::logging::info("tls", format!("using CA bundle {}", path.display()));
    } else {
        crate::logging::warn("tls", "no system CA bundle found; https may fail");
    }
}

/// nixos `/etc/ssl/certs` entries often symlink into the host store, which the
/// arx chroot hides. the bundle carries its own `nss-cacert` under `/nix/store`,
/// so fall back to that immutable copy when the well-known paths dangle.
fn find_store_ca_bundle() -> Option<PathBuf> {
    for entry in std::fs::read_dir("/nix/store").ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.contains("cacert") && !name.contains("ca-certificates") {
            continue;
        }
        for rel in [
            "etc/ssl/certs/ca-bundle.crt",
            "etc/ssl/certs/ca-certificates.crt",
            "etc/ssl/cert.pem",
        ] {
            let path = entry.path().join(rel);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// shared app state: merged config + one reqwest client.
pub struct AppState {
    pub config: Value,
    pub client: reqwest::Client,
}

impl AppState {
    pub fn new(config: Value) -> Self {
        ensure_system_ca_bundle();
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .expect("failed to build http client");
        Self { config, client }
    }
}

fn string_cfg(cfg: &Value, key: &str) -> Option<String> {
    cfg.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn reviewer_base(cfg: &Value) -> Result<String, String> {
    string_cfg(cfg, "reviewerUrl")
        .or_else(|| string_cfg(cfg, "url"))
        .ok_or_else(|| "reviewerUrl is not configured".to_string())
}

fn bridge_base(cfg: &Value) -> Option<String> {
    string_cfg(cfg, "bridgeUrl")
}

fn token(cfg: &Value) -> Option<String> {
    if let Some(token) = string_cfg(cfg, "token") {
        return Some(token);
    }
    let file = string_cfg(cfg, "tokenFile")?;
    std::fs::read_to_string(file)
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
}

fn authorised(builder: reqwest::RequestBuilder, cfg: &Value) -> reqwest::RequestBuilder {
    match auth_header(token(cfg).as_deref()) {
        Some(header) => builder.header(reqwest::header::AUTHORIZATION, header),
        None => builder,
    }
}

/// format a reqwest error plus its source chain. `Display` alone is just
/// "error sending request for url (...)" and hides the useful cause
/// (dns/connect/tls/timeout/body).
fn describe_error(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        out.push_str(": ");
        out.push_str(&cause.to_string());
        source = cause.source();
    }
    out
}

async fn send(
    state: &AppState,
    method: reqwest::Method,
    url: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let mut request = authorised(state.client.request(method.clone(), &url), &state.config);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let started = Instant::now();
    let response = request
        .send()
        .await
        .map_err(|e| format!("{url}: {}", describe_error(&e)))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("{url}: {}", describe_error(&e)))?;
    crate::logging::debug(
        "http",
        format!("{} {} -> {} in {:?}", method.as_str(), url, status, started.elapsed()),
    );
    if !status.is_success() {
        let detail = text.trim();
        return Err(if detail.is_empty() {
            format!("{url}: HTTP {status}")
        } else {
            format!("{url}: HTTP {status}: {detail}")
        });
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|e| format!("{url}: invalid json: {e}"))
}

async fn get(state: &AppState, url: String) -> Result<Value, String> {
    send(state, reqwest::Method::GET, url, None).await
}

async fn post(state: &AppState, url: String, body: Value) -> Result<Value, String> {
    send(state, reqwest::Method::POST, url, Some(body)).await
}

#[tauri::command]
pub fn config(state: State<'_, AppState>) -> Value {
    state.config.clone()
}

/// webview-side logging. the ui sends boot steps, console errors, and
/// unhandled rejections here so they land in the same file as rust startup.
#[tauri::command]
pub fn desktop_log(level: String, target: String, message: String) {
    crate::logging::log_message(&level, &target, &message);
}

async fn health_for(state: &AppState) -> Result<Value, String> {
    let reviewer_base = reviewer_base(&state.config)?;
    let overview = api_url(&reviewer_base, &["api", "overview"], &[])?;
    let reviewer = get(state, overview).await.is_ok();
    let bridge = match bridge_base(&state.config) {
        Some(base) => match api_url(&base, &["api", "health"], &[]) {
            Ok(url) => get(state, url).await.is_ok(),
            Err(_) => false,
        },
        None => false,
    };
    Ok(json!({
        "ok": reviewer || bridge,
        "reviewer": reviewer,
        "bridge": bridge
    }))
}

#[tauri::command]
pub async fn health(state: State<'_, AppState>) -> Result<Value, String> {
    health_for(&state).await
}

async fn list_sessions_for(
    state: &AppState,
    q: Option<String>,
    sort: Option<String>,
    needs_review: Option<bool>,
) -> Result<Value, String> {
    let base = reviewer_base(&state.config)?;
    let mut query: Vec<(String, String)> = Vec::new();
    if let Some(q) = q.filter(|v| !v.trim().is_empty()) {
        query.push(("q".into(), q));
    }
    if let Some(sort) = sort.filter(|v| !v.trim().is_empty()) {
        query.push(("sort".into(), sort));
    }
    if needs_review == Some(true) {
        // the reviewer recognises needsReview=1 (not a generic boolean).
        query.push(("needsReview".into(), "1".into()));
    }
    let url = api_url(&base, &["api", "sessions"], &query)?;
    let payload = get(state, url).await?;
    // map through the typed row model (validates the shape) but keep the full
    // reviewer payload the UI renders (stats, progress, lineage, ...).
    let mapped = map_session_payload(&payload);
    if mapped.is_empty() {
        return Ok(json!({ "sessions": [] }));
    }
    let ids: std::collections::HashSet<String> =
        mapped.into_iter().map(|row| row.session_id).collect();
    let mut rows = payload
        .get("sessions")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| payload.as_array().cloned())
        .unwrap_or_default();
    rows.retain(|row| {
        row.get("sessionId")
            .and_then(Value::as_str)
            .map(|id| ids.contains(id))
            .unwrap_or(false)
    });
    let mut out = payload;
    if let Some(object) = out.as_object_mut() {
        object.insert("sessions".into(), Value::Array(rows));
        Ok(out)
    } else {
        Ok(Value::Array(rows))
    }
}

#[tauri::command]
pub async fn list_sessions(
    state: State<'_, AppState>,
    q: Option<String>,
    sort: Option<String>,
    needs_review: Option<bool>,
) -> Result<Value, String> {
    list_sessions_for(&state, q, sort, needs_review).await
}

#[tauri::command]
pub async fn session_detail(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Value, String> {
    let base = reviewer_base(&state.config)?;
    let url = api_url(&base, &["api", "sessions", &session_id], &[])?;
    get(&state, url).await
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RatingBody {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[tauri::command]
pub async fn rate_session(
    state: State<'_, AppState>,
    session_id: String,
    rating: Option<i64>,
    reviewed: Option<bool>,
    notes: Option<String>,
) -> Result<Value, String> {
    let base = reviewer_base(&state.config)?;
    let url = api_url(&base, &["api", "sessions", &session_id, "rating"], &[])?;
    post(
        &state,
        url,
        serde_json::to_value(RatingBody { rating, reviewed, notes }).map_err(|e| e.to_string())?,
    )
    .await
}

#[tauri::command]
pub async fn annotate_item(
    state: State<'_, AppState>,
    session_id: String,
    item_id: String,
    rating: Option<i64>,
    tags: Option<Vec<String>>,
    note: Option<String>,
) -> Result<Value, String> {
    let base = reviewer_base(&state.config)?;
    let url = api_url(
        &base,
        &["api", "sessions", &session_id, "items", &item_id, "annotation"],
        &[],
    )?;
    post(
        &state,
        url,
        json!({
            "rating": rating,
            "tags": tags.unwrap_or_default(),
            "note": note
        }),
    )
    .await
}

#[tauri::command]
pub async fn save_progress(
    state: State<'_, AppState>,
    session_id: String,
    index: i64,
    item_id: Option<String>,
) -> Result<Value, String> {
    let base = reviewer_base(&state.config)?;
    let url = api_url(&base, &["api", "sessions", &session_id, "progress"], &[])?;
    post(&state, url, json!({ "index": index, "itemId": item_id })).await
}

/// expand the single window from quick mode into the full ui. keeps the active
/// run id in sessionStorage so the full view can focus it after the reload.
#[tauri::command]
pub async fn open_full(
    window: tauri::WebviewWindow,
    run_id: Option<String>,
) -> Result<(), String> {
    if let Some(run_id) = run_id.filter(|id| !id.trim().is_empty()) {
        let encoded = serde_json::to_string(&run_id).map_err(|e| e.to_string())?;
        window
            .eval(format!(
                "try {{ sessionStorage.setItem('dude2.focusRun', {encoded}); }} catch (_) {{}}"
            ))
            .map_err(|e| e.to_string())?;
    }
    window
        .eval("window.location.replace('index.html')")
        .map_err(|e| e.to_string())?;
    let _ = window.set_size(tauri::LogicalSize::new(1100.0, 820.0));
    let _ = window.show();
    let _ = window.unminimize();
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// tiny fake reviewer: enough of the real API for the command-layer gate.
    async fn fake_reviewer() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = match listener.accept().await {
                    Ok(pair) => pair,
                    Err(_) => break,
                };
                let mut buf = [0_u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if request.starts_with("GET /desk/") {
                    ("404 Not Found", json!({"error":"not found"}))
                } else if request.contains("GET /api/sessions") {
                    ("200 OK", json!({"sessions":[{"sessionId":"s1","runId":"r1","title":"smoke","lastUsedAt":"2026-12-19T00:00:00Z","model":"m","costUsd":0.25}]}))
                } else {
                    ("200 OK", json!({"totals":{"sessions":1}}))
                };
                let body = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn headless_command_layer_probes_health_and_lists_against_fake_reviewer() {
        let base = fake_reviewer().await;
        let state = AppState::new(json!({"reviewerUrl": base, "bridgeUrl": format!("{base}/desk")}));
        let health = health_for(&state).await.unwrap();
        assert_eq!(health["reviewer"], true);
        assert_eq!(health["bridge"], false);

        let listed = list_sessions_for(&state, Some("smoke".into()), Some("newest".into()), Some(true))
            .await
            .unwrap();
        assert_eq!(listed["sessions"][0]["sessionId"], "s1");
        assert_eq!(listed["sessions"][0]["title"], "smoke");
    }

    #[test]
    fn command_layer_keeps_auth_in_the_rust_client() {
        let state = AppState::new(json!({"reviewerUrl": "https://example.ts.net", "token": "s3cret"}));
        assert_eq!(auth_header(token(&state.config).as_deref()), Some("Bearer s3cret".into()));
    }
}
