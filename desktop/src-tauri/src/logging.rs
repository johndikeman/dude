//! dependency-free startup + webview logging for the desktop shell.
//!
//! the packaged app is often launched from a terminal on a desktop where a
//! blank webview is otherwise indistinguishable from a crash. every line goes
//! to stderr *and* to a log file (`~/.local/state/dude2-desktop/desktop.log`
//! by default) so both the launcher and the ui can explain where they stopped.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const LOG_ENV: &str = "DUDE2_DESKTOP_LOG";
const APP_DIR: &str = "dude2-desktop";
const LOG_FILE: &str = "desktop.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "debug" | "trace" => Self::Debug,
            "warn" | "warning" => Self::Warn,
            "error" | "fatal" => Self::Error,
            _ => Self::Info,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }
}

/// resolve the log destination. `DUDE2_DESKTOP_LOG` wins; `stderr`/`off`
/// disables the file. otherwise use XDG state, then `$HOME/.local/state`.
pub fn log_path(env: &HashMap<String, String>, xdg_state: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = env.get(LOG_ENV).map(|v| v.trim()).filter(|v| !v.is_empty()) {
        if matches!(raw, "stderr" | "off" | "none") {
            return None;
        }
        return Some(PathBuf::from(raw));
    }
    let base = xdg_state
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env.get("XDG_STATE_HOME")
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
        .or_else(|| {
            env.get("HOME")
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .map(|home| PathBuf::from(home).join(".local/state"))
        })
        .unwrap_or_else(|| PathBuf::from("."));
    Some(base.join(APP_DIR).join(LOG_FILE))
}

pub fn format_line(level: Level, target: &str, message: &str, unix_ms: u128) -> String {
    format!("{unix_ms} {:<5} {target}: {message}", level.label())
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub struct Logger {
    path: Option<PathBuf>,
    verbose: bool,
    file: Mutex<Option<std::fs::File>>,
}

impl Logger {
    pub fn new(path: Option<PathBuf>, verbose: bool) -> Self {
        let file = path.as_ref().and_then(|path| {
            if let Some(parent) = path.parent() {
                if let Err(err) = std::fs::create_dir_all(parent) {
                    eprintln!("dude2-desktop: cannot create log dir {}: {err}", parent.display());
                    return None;
                }
            }
            match OpenOptions::new().create(true).append(true).open(path) {
                Ok(file) => Some(file),
                Err(err) => {
                    eprintln!("dude2-desktop: cannot open log {}: {err}", path.display());
                    None
                }
            }
        });
        Self {
            path,
            verbose,
            file: Mutex::new(file),
        }
    }

    pub fn log(&self, level: Level, target: &str, message: impl AsRef<str>) {
        if level == Level::Debug && !self.verbose {
            return;
        }
        let line = format_line(level, target, message.as_ref(), now_ms());
        eprintln!("{line}");
        if let Ok(mut guard) = self.file.lock() {
            if let Some(file) = guard.as_mut() {
                let _ = writeln!(file, "{line}");
                let _ = file.flush();
            }
        }
    }

    pub fn path(&self) -> Option<&PathBuf> {
        self.path.as_ref()
    }

    pub fn info(&self, target: &str, message: impl AsRef<str>) {
        self.log(Level::Info, target, message);
    }

    pub fn warn(&self, target: &str, message: impl AsRef<str>) {
        self.log(Level::Warn, target, message);
    }

    pub fn error(&self, target: &str, message: impl AsRef<str>) {
        self.log(Level::Error, target, message);
    }

    pub fn debug(&self, target: &str, message: impl AsRef<str>) {
        self.log(Level::Debug, target, message);
    }
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

pub fn init(env: &HashMap<String, String>, verbose: bool) -> &'static Logger {
    LOGGER.get_or_init(|| {
        let path = log_path(env, None);
        let logger = Logger::new(path, verbose);
        match logger.path() {
            Some(path) => logger.info("logging", format!("writing to {} (stderr too)", path.display())),
            None => logger.info("logging", "writing to stderr only"),
        }
        logger
    })
}

fn global_log(level: Level, target: &str, message: impl AsRef<str>) {
    match LOGGER.get() {
        Some(logger) => logger.log(level, target, message),
        None => eprintln!("{}", format_line(level, target, message.as_ref(), now_ms())),
    }
}

pub fn info(target: &str, message: impl AsRef<str>) {
    global_log(Level::Info, target, message);
}

pub fn warn(target: &str, message: impl AsRef<str>) {
    global_log(Level::Warn, target, message);
}

pub fn error(target: &str, message: impl AsRef<str>) {
    global_log(Level::Error, target, message);
}

pub fn debug(target: &str, message: impl AsRef<str>) {
    global_log(Level::Debug, target, message);
}

/// entrypoint for the `desktop_log` tauri command invoked by the webview.
pub fn log_message(level: &str, target: &str, message: &str) {
    global_log(Level::parse(level), target, message);
}

pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        error("panic", info.to_string());
        previous(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn default_path_uses_home_state_dir() {
        let path = log_path(&env(&[("HOME", "/home/tester")]), None).unwrap();
        assert_eq!(
            path,
            PathBuf::from("/home/tester/.local/state/dude2-desktop/desktop.log")
        );
    }

    #[test]
    fn xdg_state_and_explicit_override_win() {
        let path = log_path(
            &env(&[("HOME", "/home/tester"), ("XDG_STATE_HOME", "/state")]),
            None,
        )
        .unwrap();
        assert_eq!(path, PathBuf::from("/state/dude2-desktop/desktop.log"));

        let path = log_path(
            &env(&[(LOG_ENV, "/tmp/custom.log"), ("HOME", "/home/tester")]),
            None,
        )
        .unwrap();
        assert_eq!(path, PathBuf::from("/tmp/custom.log"));

        assert_eq!(log_path(&env(&[(LOG_ENV, "stderr")]), None), None);
    }

    #[test]
    fn lines_name_the_level_and_target() {
        let line = format_line(Level::Warn, "webview", "page load started", 42);
        assert_eq!(line, "42 WARN  webview: page load started");
        assert_eq!(Level::parse("error"), Level::Error);
        assert_eq!(Level::parse("nonsense"), Level::Info);
    }

    #[test]
    fn logger_appends_to_the_file() {
        let dir = std::env::temp_dir().join(format!(
            "dude2-log-test-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let path = dir.join("desktop.log");
        let logger = Logger::new(Some(path.clone()), true);
        logger.info("startup", "hello");
        logger.debug("ui", "verbose line");
        logger.warn("ui", "warning line");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("INFO  startup: hello"), "{text}");
        assert!(text.contains("DEBUG ui: verbose line"), "{text}");
        assert!(text.contains("WARN  ui: warning line"), "{text}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
