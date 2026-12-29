//! 系统托盘：设备列表（打勾当前设备）、打开主界面、设置、退出。

use crate::state::App;
use adbm_core::adb::devices::Device;
use serde_json::json;
use std::sync::Arc;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::Manager;

pub fn build_menu(app: &Arc<App>, devices: &[Device]) -> tauri::Result<Menu<tauri::Wry>> {
    let h = app.handle.clone();
    let menu = Menu::new(&h)?;
    let open = MenuItem::with_id(&h, "show", "打开主界面", true, None::<&str>)?;
    let settings = MenuItem::with_id(&h, "settings", "设置…", true, None::<&str>)?;
    menu.append(&open)?;
    menu.append(&settings)?;
    menu.append(&PredefinedMenuItem::separator(&h)?)?;
    let current = app.tray_current.lock().unwrap().clone();
    if devices.is_empty() {
        let none = MenuItem::with_id(&h, "none", "（没有已连接设备）", false, None::<&str>)?;
        menu.append(&none)?;
    } else {
        for d in devices.iter().take(10) {
            let name = if d.model.is_empty() { d.serial.clone() } else { format!("{} · {}", d.model, d.serial) };
            let checked = !current.is_empty() && current == d.serial;
            let item = CheckMenuItem::with_id(&h, format!("dev:{}", d.serial), name, true, checked, None::<&str>)?;
            menu.append(&item)?;
        }
    }
    menu.append(&PredefinedMenuItem::separator(&h)?)?;
    let quit = MenuItem::with_id(&h, "quit", "退出", true, None::<&str>)?;
    menu.append(&quit)?;
    Ok(menu)
}

pub fn refresh(app: &Arc<App>, devices: &[Device]) {
    let Some(tray) = app.handle.tray_by_id("main") else { return };
    if let Ok(menu) = build_menu(app, devices) {
        let _ = tray.set_menu(Some(menu));
    }
}

pub fn create(app: &Arc<App>) {
    let h = app.handle.clone();
    if h.tray_by_id("main").is_some() {
        return;
    }
    let icon_bytes = adbm_core::bundled_dir()
        .map(|d| d.join("icon.png"))
        .and_then(|p| std::fs::read(p).ok())
        .unwrap_or_default();
    let mut b = TrayIconBuilder::with_id("main").tooltip("ADB 手机管家");
    if !icon_bytes.is_empty() {
        if let Ok(img) = tauri::image::Image::from_bytes(&icon_bytes) {
            b = b.icon(img);
        }
    } else if let Some(icon) = h.default_window_icon().cloned() {
        b = b.icon(icon);
    }
    let devices = app.tray_devices.lock().unwrap().clone();
    if let Ok(menu) = build_menu(app, &devices) {
        b = b.menu(&menu).show_menu_on_left_click(false);
    }
    let app2 = app.clone();
    let app3 = app.clone();
    let r = b
        .on_menu_event(move |_tray, ev| {
            let id = ev.id().as_ref().to_string();
            match id.as_str() {
                "show" => app2.show_window(),
                "settings" => {
                    app2.show_window();
                    app2.emit("tray:openSettings", json!({}));
                }
                "quit" => {
                    app2.quitting.store(true, std::sync::atomic::Ordering::Relaxed);
                    crate::hotkey::stop();
                    app2.handle.exit(0);
                }
                other => {
                    if let Some(serial) = other.strip_prefix("dev:") {
                        *app2.tray_current.lock().unwrap() = serial.to_string();
                        app2.emit("tray:selectDevice", json!({"serial": serial}));
                        refresh(&app2, &app2.tray_devices.lock().unwrap().clone());
                        app2.show_window();
                    }
                }
            }
        })
        .on_tray_icon_event(move |_tray, ev| {
            let app2 = app3.clone();
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                if let Some(w) = app2.main_window() {
                    let visible = w.is_visible().unwrap_or(false);
                    if visible {
                        let _ = w.set_focus();
                    } else {
                        app2.show_window();
                    }
                }
            }
        })
        .build(&h);
    if let Err(e) = r {
        eprintln!("[tray] 创建失败：{}", e);
    }
}

pub fn destroy(app: &Arc<App>) {
    if let Some(tray) = app.handle.tray_by_id("main") {
        let _ = tray.set_visible(false);
    }
}
