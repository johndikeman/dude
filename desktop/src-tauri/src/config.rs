//! embedded defaults + generated config.json merge.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// defaults embedded in the binary. the nix module writes the same shape, so
/// a missing/broken file still boots with a sane app.
pub fn defaults() -> Value {
    json!({
        "theme": "midnight",
        "url": "https://vps-cd94971d.taild3c4d8.ts.net",
        "bridgeUrl": "https://vps-cd94971d.taild3c4d8.ts.net/desk",
        "reviewerUrl": "https://vps-cd94971d.taild3c4d8.ts.net",
        "quickKey": "SUPER+D",
        "qtPicsDir": "",
        "qtSeed": 7,
        "animations": true,
        "keymap": {},
        "android": { "unsignedApk": true }
    })
}

/// key-wise recursive merge: file values win, objects merge, arrays replace.
pub fn merge_config(mut defaults: Value, file: Value) -> Value {
    match (&mut defaults, file) {
        (Value::Object(base), Value::Object(over)) => {
            for (key, value) in over {
                let merged = match base.remove(&key) {
                    Some(existing) => merge_config(existing, value),
                    None => value,
                };
                base.insert(key, merged);
            }
            Value::Object(base.clone())
        }
        (_, other) => other,
    }
}


/// javascript injected into the webview before the UI modules run. it carries
/// the merged config (including any optional token) plus the quick route flag.
pub fn webview_script(config: &Value, quick: bool) -> String {
    let json = serde_json::to_string(config).unwrap_or_else(|_| "{}".into());
    let json = json
        .replace("</", "<\\/")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!(
        "window.__DUDE2_CONFIG__ = {json}; window.__DUDE2_QUICK__ = {};",
        if quick { "true" } else { "false" }
    )
}

/// resolve the config path: DUDE2_DESKTOP_CONFIG beats XDG.
pub fn resolve_config_path(env: &std::collections::HashMap<String, String>, xdg: Option<&Path>) -> PathBuf {
    if let Some(path) = env.get("DUDE2_DESKTOP_CONFIG") {
        if !path.trim().is_empty() {
            return PathBuf::from(path);
        }
    }
    let base = xdg
        .map(Path::to_path_buf)
        .or_else(|| env.get("XDG_CONFIG_HOME").map(PathBuf::from))
        .or_else(|| env.get("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|| PathBuf::from(".config"));
    base.join("dude2-desktop/config.json")
}

/// load and merge; malformed json returns defaults + a warning, never panics.
pub fn load_config(path: &Path) -> (Value, Option<String>) {
    match std::fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(file) => (merge_config(defaults(), file), None),
            Err(e) => (defaults(), Some(format!("invalid {}: {e}", path.display()))),
        },
        Err(_) => (defaults(), None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn defaults_load_without_a_file() {
        let (cfg, warn) = load_config(Path::new("/definitely/not/here.json"));
        assert!(warn.is_none());
        assert_eq!(cfg["theme"], "midnight");
        assert_eq!(cfg["keymap"], json!({}));
    }

    #[test]
    fn merge_is_keywise_and_partial() {
        let merged = merge_config(defaults(), json!({"theme":"day","keymap":{"next":["n"]}}));
        assert_eq!(merged["theme"], "day");
        assert_eq!(merged["keymap"]["next"], json!(["n"]));
        assert_eq!(merged["quickKey"], "SUPER+D");
        assert_eq!(merged["android"]["unsignedApk"], true);
    }

    #[test]
    fn partial_merge_preserves_unrelated_defaults() {
        let cfg = merge_config(defaults(), json!({"keymap": {"next": ["n"]}}));
        assert_eq!(cfg["keymap"]["next"], json!(["n"]));
        assert_eq!(cfg["theme"], "midnight");
    }


    #[test]
    fn webview_script_injects_config_and_quick_flag() {
        let script = webview_script(&json!({"bridgeUrl": "https://x/desk", "token": "t"}), true);
        assert!(script.starts_with("window.__DUDE2_CONFIG__ = {"));
        assert!(script.contains(r#""bridgeUrl":"https://x/desk""#));
        assert!(script.ends_with("window.__DUDE2_QUICK__ = true;"));
        assert!(webview_script(&json!({}), false).ends_with("window.__DUDE2_QUICK__ = false;"));
    }

    #[test]
    fn env_path_beats_xdg() {
        let mut env = HashMap::new();
        env.insert("DUDE2_DESKTOP_CONFIG".into(), "/tmp/custom.json".into());
        let path = resolve_config_path(&env, Some(Path::new("/tmp/xdg")));
        assert_eq!(path, PathBuf::from("/tmp/custom.json"));
        let empty = HashMap::new();
        let xdg = resolve_config_path(&empty, Some(Path::new("/tmp/xdg")));
        assert_eq!(xdg, PathBuf::from("/tmp/xdg/dude2-desktop/config.json"));
    }
}
