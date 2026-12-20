//! bridge NDJSON -> typed stream events for the compact quick view.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamEvent {
    Run { run_id: String },
    Delta { text: String },
    Usage { input: u64, output: u64, cost_usd: f64, model: Option<String> },
    Done,
    Error { message: String },
}

fn assistant_text(entry: &Value) -> Option<String> {
    let msg = entry.get("message")?;
    if msg.get("role")?.as_str()? != "assistant" {
        return None;
    }
    let parts = msg.get("content")?.as_array()?;
    let text: String = parts
        .iter()
        .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|p| p.get("text").and_then(Value::as_str))
        .collect();
    if text.is_empty() { None } else { Some(text) }
}

/// map one bridge NDJSON line to events. malformed lines never panic.
pub fn map_stream_line(line: &str) -> Vec<StreamEvent> {
    let entry: Value = match serde_json::from_str(line.trim()) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    match entry.get("type").and_then(Value::as_str).unwrap_or("") {
        "run" => entry
            .get("runId")
            .and_then(Value::as_str)
            .map(|id| vec![StreamEvent::Run { run_id: id.to_string() }])
            .unwrap_or_default(),
        "delta" => entry
            .get("text")
            .and_then(Value::as_str)
            .map(|text| vec![StreamEvent::Delta { text: text.to_string() }])
            .unwrap_or_default(),
        "usage" => vec![StreamEvent::Usage {
            input: entry.get("input").and_then(Value::as_u64).unwrap_or(0),
            output: entry.get("output").and_then(Value::as_u64).unwrap_or(0),
            cost_usd: entry.get("costUsd").and_then(Value::as_f64).unwrap_or(0.0),
            model: entry.get("model").and_then(Value::as_str).map(str::to_string),
        }],
        "done" => vec![StreamEvent::Done],
        "error" => vec![StreamEvent::Error {
            message: entry
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("run failed")
                .to_string(),
        }],
        _ => assistant_text(&entry)
            .map(|text| vec![StreamEvent::Delta { text }])
            .unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_bridge_events_exactly() {
        assert_eq!(
            map_stream_line(r#"{"type":"run","runId":"r1"}"#),
            vec![StreamEvent::Run { run_id: "r1".into() }]
        );
        assert_eq!(
            map_stream_line(r#"{"type":"delta","text":"hi"}"#),
            vec![StreamEvent::Delta { text: "hi".into() }]
        );
        assert_eq!(map_stream_line(r#"{"type":"done"}"#), vec![StreamEvent::Done]);
        assert_eq!(
            map_stream_line(r#"{"type":"error","message":"boom"}"#),
            vec![StreamEvent::Error { message: "boom".into() }]
        );
    }

    #[test]
    fn malformed_lines_are_skipped_not_panics() {
        assert!(map_stream_line("{nope").is_empty());
        assert!(map_stream_line("").is_empty());
    }

    #[test]
    fn assistant_entries_fall_back_to_delta() {
        let line = r#"{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"hé 🌍"}]}}"#;
        assert_eq!(map_stream_line(line), vec![StreamEvent::Delta { text: "hé 🌍".into() }]);
    }
}
