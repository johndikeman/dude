//! pure, testable core of the dude2 desktop shell, plus the tauri command
//! layer behind the `desktop` feature.

pub mod config;
pub mod logging;
pub mod quick;
pub mod reviewer;
pub mod tailscale;

#[cfg(feature = "desktop")]
pub mod commands;

pub use config::{merge_config, resolve_config_path};
