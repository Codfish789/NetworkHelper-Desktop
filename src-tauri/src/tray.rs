use crate::core_client::CoreClient;
use reqwest::Method;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub fn setup_tray(app: &AppHandle, core: CoreClient) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "open", "Open NetworkHelper Desktop", true, None::<&str>)?;
    let optimize = MenuItem::with_id(app, "optimize", "Quick Probe & Optimize", true, None::<&str>)?;
    let restore = MenuItem::with_id(app, "restore", "Restore Hosts", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Desktop UI (Core Keeps Running)", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&show, &sep, &optimize, &restore, &sep, &quit])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("NetworkHelper Desktop");

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let core_menu = core.clone();
    builder
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "optimize" => {
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/apply",
                            Some(serde_json::json!({ "source": "desktop-tray" })),
                        )
                        .await;
                });
            }
            "restore" => {
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/restore",
                            Some(serde_json::json!({ "fromBackup": false })),
                        )
                        .await;
                });
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(win) = tray.app_handle().get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        })
        .build(app)?;
    Ok(())
}
