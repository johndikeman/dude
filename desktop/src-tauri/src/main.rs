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
    use dude2_desktop::logging;
    use std::collections::HashMap;
    use tauri::webview::PageLoadEvent;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let args: Vec<String> = std::env::args().collect();
    let quick = args.iter().any(|a| a == "--quick");
    let verbose = args.iter().any(|a| a == "--verbose");
    let env: HashMap<String, String> = std::env::vars().collect();
    logging::init(&env, verbose);
    logging::install_panic_hook();

    logging::info(
        "startup",
        format!(
            "dude2-desktop {} pid={} mode={}",
            env!("CARGO_PKG_VERSION"),
            std::process::id(),
            if quick { "quick" } else { "full" }
        ),
    );

    let path = resolve_config_path(&env, None);
    let config_path = path.display().to_string();
    logging::info("config", format!("loading {config_path}"));
    let (config, warning) = load_config(&path);
    if let Some(w) = warning {
        logging::warn("config", &w);
    }
    let reviewer = config
        .get("reviewerUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("<unset>");
    let bridge = config
        .get("bridgeUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("<unset>");
    logging::info(
        "config",
        format!("reviewerUrl={reviewer} bridgeUrl={bridge} token={}", if config.get("token").is_some() || config.get("tokenFile").is_some() { "configured" } else { "none" }),
    );
    let script = webview_script(&config, quick);

    let result = tauri::Builder::default()
        .manage(AppState::new(config))
        .setup(move |app| {
            let url = if quick {
                WebviewUrl::App("index.html?quick=1".into())
            } else {
                WebviewUrl::App("index.html".into())
            };
            let (width, height) = if quick { (760.0, 560.0) } else { (1100.0, 820.0) };
            logging::info(
                "webview",
                format!("building main window url={url:?} size={width}x{height}"),
            );
            let window = WebviewWindowBuilder::new(app, "main", url)
                .title("dude2")
                .inner_size(width, height)
                .resizable(true)
                .initialization_script(script)
                .on_page_load(|_window, payload| {
                    let event = match payload.event() {
                        PageLoadEvent::Started => "started",
                        PageLoadEvent::Finished => "finished",
                    };
                    logging::info("webview", format!("page load {event} url={}", payload.url()));
                })
                .build()
                .map_err(|err| {
                    logging::error("webview", format!("window build failed: {err}"));
                    err
                })?;
            logging::info(
                "webview",
                format!("window built; visible={}", window.is_visible().unwrap_or(false)),
            );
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
            commands::desktop_log,
        ])
        .run(tauri::generate_context!());

    if let Err(err) = &result {
        logging::error("tauri", format!("run failed: {err}"));
    }
    result.expect("failed to run dude2-desktop");
}
