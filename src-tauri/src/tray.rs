use crate::core_client::CoreClient;
use crate::i18n::Locale;
use crate::service_bridge::ServiceBridge;
use reqwest::Method;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub const MAIN_TRAY_ID: &str = "main-tray";

fn build_tray_menu(app: &AppHandle, locale: Locale) -> tauri::Result<Menu<tauri::Wry>> {
    let s = locale.tray_strings();
    let show = MenuItem::with_id(app, "open", s.open, true, None::<&str>)?;
    let optimize = MenuItem::with_id(app, "optimize", s.optimize, true, None::<&str>)?;
    let restore = MenuItem::with_id(app, "restore", s.restore, true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", s.quit, true, None::<&str>)?;

    Menu::with_items(app, &[&show, &sep, &optimize, &restore, &sep, &quit])
}

pub fn update_tray_locale(app: &AppHandle, locale_tag: &str) -> Result<(), String> {
    let locale = Locale::from_tag(locale_tag);
    let s = locale.tray_strings();
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let menu = build_tray_menu(app, locale).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        let _ = tray.set_tooltip(Some(s.tooltip));
    }
    Ok(())
}

pub fn setup_tray(
    app: &AppHandle,
    core: CoreClient,
    service: ServiceBridge,
) -> tauri::Result<()> {
    let initial_locale = Locale::detect_system();
    let s = initial_locale.tray_strings();
    let menu = build_tray_menu(app, initial_locale)?;

    let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .menu(&menu)
        .tooltip(s.tooltip);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let core_menu = core.clone();
    let svc_menu = service.clone();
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
                // Gracefully stop any user sidecar child before exiting so no orphan process remains.
                let app_handle = app.clone();
                let c = core_menu.clone();
                let s = svc_menu.clone();
                tauri::async_runtime::spawn(async move {
                    s.stop_user_sidecar_graceful(&c).await;
                    app_handle.exit(0);
                });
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
