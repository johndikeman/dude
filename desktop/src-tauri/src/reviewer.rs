//! reviewer payload mapping + auth header source (never exposed to JS).

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionRow {
    pub session_id: String,
    pub run_id: Option<String>,
    pub title: Option<String>,
    pub last_used_at: Option<String>,
    pub model: String,
    pub cost_usd: f64,
}

/// map `{sessions:[...]}` (or a bare array) into typed rows.
pub fn map_session_payload(json: &Value) -> Vec<SessionRow> {
    let rows = json
        .get("sessions")
        .and_then(Value::as_array)
        .or_else(|| json.as_array());
    rows.map(|rows| {
        rows.iter()
            .filter_map(|row| {
                let session_id = row.get("sessionId")?.as_str()?.to_string();
                Some(SessionRow {
                    session_id,
                    run_id: row.get("runId").and_then(Value::as_str).map(str::to_string),
                    title: row.get("title").and_then(Value::as_str).map(str::to_string),
                    last_used_at: row
                        .get("lastUsedAt")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    model: row
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string(),
                    cost_usd: row.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0),
                })
            })
            .collect()
    })
    .unwrap_or_default()
}


fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// compose an api url from a base (possibly with a `/desk` style prefix),
/// path segments, and query pairs. path segments are percent-encoded.
pub fn api_url(base: &str, segments: &[&str], query: &[(String, String)]) -> Result<String, String> {
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("endpoint is not configured".into());
    }
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(format!("invalid endpoint: {base}"));
    }
    let mut url = base.to_string();
    for segment in segments {
        url.push('/');
        url.push_str(&percent_encode(segment.trim_matches('/')));
    }
    if !query.is_empty() {
        url.push('?');
        let encoded = query
            .iter()
            .map(|(key, value)| format!("{}={}", percent_encode(key), percent_encode(value)))
            .collect::<Vec<_>>()
            .join("&");
        url.push_str(&encoded);
    }
    Ok(url)
}

/// server-side bearer header; the token never crosses into the webview.
pub fn auth_header(token: Option<&str>) -> Option<String> {
    token
        .filter(|t| !t.trim().is_empty())
        .map(|t| format!("Bearer {}", t.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_list_rows_and_new_fields() {
        let rows = map_session_payload(&json!({"sessions":[
            {"sessionId":"s1","runId":"r1","title":"Fix bridge","lastUsedAt":"2026-12-19T00:00:00Z","model":"m","costUsd":0.5}
        ]}));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title.as_deref(), Some("Fix bridge"));
        assert_eq!(rows[0].last_used_at.as_deref(), Some("2026-12-19T00:00:00Z"));
        assert_eq!(rows[0].model, "m");
    }

    #[test]
    fn auth_header_is_server_side_and_optional() {
        assert_eq!(auth_header(Some("abc")), Some("Bearer abc".into()));
        assert_eq!(auth_header(Some("  ")), None);
        assert_eq!(auth_header(None), None);
    }


    #[test]
    fn api_url_keeps_path_prefix_and_encodes_segments() {
        let url = api_url(
            "https://vps.tailnet.ts.net/desk/",
            &["api", "sessions", "a b/c"],
            &[("needsReview".into(), "true".into())],
        )
        .unwrap();
        assert_eq!(
            url,
            "https://vps.tailnet.ts.net/desk/api/sessions/a%20b%2Fc?needsReview=true"
        );
        assert_eq!(api_url("", &[], &[]).unwrap_err(), "endpoint is not configured");
        assert!(api_url("vps", &[], &[]).is_err());
    }

    #[test]
    fn malformed_payload_is_empty_not_a_panic() {
        assert!(map_session_payload(&json!({"sessions":"nope"})).is_empty());
    }
}
