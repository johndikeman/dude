//! pure, testable core of the dude2 desktop shell. the thin tauri command
//! layer lives in main.rs and stays untested glue.

pub mod config;
pub mod quick;
pub mod reviewer;
pub mod tailscale;

pub use config::{merge_config, resolve_config_path};
