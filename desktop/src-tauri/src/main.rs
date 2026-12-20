//! dude2-desktop entrypoint. the packaged tauri build wraps the same UI and
//! calls the command layer in commands.rs. without the desktop feature the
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
    use dude2_desktop::commands::{self, AppState};
    use dude2_desktop::config::{load_config, resolve_config_path, webview_script};
    use std::collections::HashMap;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let args: Vec<String> = std::env::args().collect();
    let quick = args.iter().any(|a| a == "--quick");
    let env: HashMap<String, String> = std::env::vars().collect();
    let path = resolve_config_path(&env, None);
    let (config, warning) = load_config(&path);
    if let Some(w) = warning {
        eprintln!("dude2-desktop: {w}");
    }
    let script = webview_script(&config, quick);

    tauri::Builder::default()
        .manage(AppState::new(config))
        .setup(move |app| {
            let url = if quick {
                WebviewUrl::App("index.html?quick=1".into())
            } else {
                WebviewUrl::App("index.html".into())
            };
            let (width, height) = if quick { (760.0, 560.0) } else { (1100.0, 820.0) };
            WebviewWindowBuilder::new(app, "main", url)
                .title("dude2")
                .inner_size(width, height)
                .resizable(true)
                .initialization_script(script)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::config,
            commands::health,
            commands::list_sessions,
            commands::session_detail,
            commands::rate_session,
            commands::annotate_item,
            commands::save_progress,
            commands::open_full,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run dude2-desktop");
}
