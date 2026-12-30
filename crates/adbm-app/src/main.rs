//! ADB 手机管家 · Tauri 2 外壳入口。
//! 渲染层还是原来那套 HTML/CSS/JS，只把 Electron 的 IPC 换成了 Tauri invoke。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod actions;
mod dispatch;
mod embed;
mod host;
mod hotkey;
mod native;
mod state;
mod tray;

use state::App;
use std::sync::Arc;
use tauri::Manager;

#[tauri::command]
async fn adbm(
    app: tauri::State<'_, Arc<App>>,
    channel: String,
    args: Vec<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let a = app.inner().clone();
    let ch = channel.clone();
    let out = tauri::async_runtime::spawn_blocking(move || dispatch::dispatch(&a, &ch, &args))
        .await
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn wire_progress(app: &Arc<App>) {
    // 传输队列
    let a = app.clone();
    adbm_core::transfer::init(
        &app.adb.path().map(|p| p.display().to_string()).unwrap_or_default(),
        Box::new(move |list| a.emit("xf:update", list)),
    );
    // scrcpy 下载进度 / 实时帧率
    let a = app.clone();
    adbm_core::scrcpy::set_progress(Box::new(move |p| a.emit("scrcpy:progress", p)));
    let a = app.clone();
    adbm_core::scrcpy::set_stats_handler(Box::new(move |s| a.emit("scrcpy:stats", s)));
    // 应用内更新下载进度
    let a = app.clone();
    adbm_core::update::set_progress(Box::new(move |p| a.emit("app:updateProgress", p)));
    // SDK 组件下载进度
    let a = app.clone();
    adbm_core::sdk_repo::set_progress(Box::new(move |p| a.emit("sdk:progress", p)));
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // 随包资源：开发版落在仓库 resources/，打包版落在安装目录 resources/
            if let Ok(res) = app.path().resource_dir() {
                let p = res.join("resources");
                if p.is_dir() {
                    std::env::set_var("ADBM_RESOURCES", &p);
                }
            }
            let a = App::new(app.handle().clone());
            app.manage(a.clone());
            wire_progress(&a);

            // adb server 起来，失败也不拦着界面
            std::thread::spawn({
                let a = a.clone();
                move || {
                    a.adb.start_server();
                    actions::poll_devices(&a, true);
                    actions::auto_reconnect_once(&a);
                }
            });

            tray::create(&a);
            hotkey::start(&a);
            let applied = hotkey::apply(&a);
            let _ = applied;
            embed::warm(&a);
            actions::start_poller(&a);
            Ok(())
        })
        .on_window_event(|window, ev| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
                let a = window.app_handle().state::<Arc<App>>().inner().clone();
                if a.tray_enabled() && !a.quitting.load(std::sync::atomic::Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![adbm])
        .run(tauri::generate_context!())
        .expect("ADB 手机管家启动失败");
}
