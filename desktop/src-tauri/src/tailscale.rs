//! tailscale detection + endpoint probe evaluation.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TailscaleStatus {
    pub available: bool,
    pub backend_state: String,
    pub host: Option<String>,
}

/// parse `tailscale status --json`. missing/odd shapes are "not running".
pub fn parse_status(json: &str) -> TailscaleStatus {
    let value: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    let backend = value
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let host = value
        .get("Self")
        .and_then(|s| s.get("DNSName"))
        .and_then(Value::as_str)
        .map(|s| s.trim_end_matches('.').to_string());
    TailscaleStatus {
        available: backend == "Running",
        backend_state: backend,
        host,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProbeResult {
    pub online: bool,
    pub message: String,
}

/// online only when a probe succeeded. a stopped backend always names
/// tailscale so the UI can show the friendly "turn tailscale on" state.
pub fn evaluate_probe(
    status: Option<&TailscaleStatus>,
    reviewer_ok: bool,
    bridge_ok: bool,
    endpoint: &str,
) -> ProbeResult {
    if reviewer_ok || bridge_ok {
        return ProbeResult { online: true, message: "online".into() };
    }
    if let Some(status) = status {
        if !status.available {
            return ProbeResult {
                online: false,
                message: format!("tailscale is off ({}); start tailscale and retry", status.backend_state),
            };
        }
    }
    ProbeResult {
        online: false,
        message: format!("cannot reach {endpoint}; check tailscale/settings and retry"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_running_stopped_and_missing() {
        let running = parse_status(r#"{"BackendState":"Running","Self":{"DNSName":"vps.tailnet.ts.net."}}"#);
        assert!(running.available);
        assert_eq!(running.host.as_deref(), Some("vps.tailnet.ts.net"));
        let stopped = parse_status(r#"{"BackendState":"Stopped","Self":{"DNSName":"x."}}"#);
        assert!(!stopped.available);
        let missing = parse_status("not json");
        assert!(!missing.available);
        assert_eq!(missing.backend_state, "");
    }

    #[test]
    fn evaluate_online_only_on_probe_success() {
        let running = parse_status(r#"{"BackendState":"Running"}"#);
        assert!(evaluate_probe(Some(&running), true, false, "e").online);
        assert!(evaluate_probe(None, false, true, "e").online);
        let offline = evaluate_probe(Some(&running), false, false, "https://vps");
        assert!(!offline.online);
        assert!(offline.message.contains("https://vps"));
    }

    #[test]
    fn stopped_backend_names_tailscale_and_android_skips_cli() {
        let stopped = parse_status(r#"{"BackendState":"Stopped"}"#);
        let offline = evaluate_probe(Some(&stopped), false, false, "e");
        assert!(offline.message.to_lowercase().contains("tailscale"));
        // android passes None (no CLI) and relies on the probe result
        let android = evaluate_probe(None, false, false, "https://tailnet");
        assert!(!android.online);
        assert!(android.message.contains("https://tailnet"));
    }
}
