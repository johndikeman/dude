//! dude2-desktop entrypoint. the packaged tauri build wraps the same UI and
//! calls the pure command core in lib.rs. without the desktop feature the
//! binary is a tiny dev probe so `cargo test` stays light.

#[cfg(not(feature = "desktop"))]
fn main() {
    let quick_mode = std::env::args().any(|a| a == "--quick");
    let path = std::env::var("DUDE2_DESKTOP_CONFIG").unwrap_or_default();
    println!("dude2-desktop {} (config={})", if quick_mode { "quick" } else { "full" }, path);
    let _ = std::mem::size_of::<dude2_desktop::quick::StreamEvent>();
}

#[cfg(feature = "desktop")]
fn main() {
    use dude2_desktop::config::{load_config, resolve_config_path};
    use std::collections::HashMap;

    let env: HashMap<String, String> = std::env::vars().collect();
    let path = resolve_config_path(&env, None);
    let (_cfg, warning) = load_config(&path);
    if let Some(w) = warning {
        eprintln!("dude2-desktop: {w}");
    }
    tauri::Builder::default()
        .setup(|app| {
            // single instance / quick->full focus is handled by the tauri
            // single-instance plugin in the packaged build; keep the core here.
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![])
        .run(tauri::generate_context!())
        .expect("failed to run dude2-desktop");
}
