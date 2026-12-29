//! 基础分组：应用信息、adb 路径、设备、无线、设置、诊断、快捷键、托盘、外壳。

use super::{Args, R};
use crate::host;
use crate::hotkey;
use crate::state::App;
use crate::tray;
use adbm_core::adb::{devices, wireless};
use adbm_core::paths;
use adbm_core::runner::RunOpts;
use adbm_core::toolchain;
use adbm_core::update;
use serde_json::{json, Value};
use std::sync::Arc;

fn current_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

fn adb_info(app: &Arc<App>) -> Value {
    let manual = app.store.snapshot().adb_path;
    let bundled = adbm_core::bundled_dir().unwrap_or_default();
    serde_json::to_value(devices::info(&app.adb, &manual, &bundled)).unwrap_or(Value::Null)
}

pub fn handle(app: &Arc<App>, ch: &str, a: &Args) -> Option<R> {
    let mut known = true;
    let r: R = (|| -> R {
    match ch {
        // ---------------------------------------------------------- 应用
        "app:init" => Ok(json!({
            "adbPath": app.adb.path().map(|p| p.display().to_string()).unwrap_or_default(),
            "adb": adb_info(app),
            "version": serde_json::to_value(devices::version(&app.adb)).unwrap_or(Value::Null),
            "wireless": app.store.wireless(),
            "settings": app.store.settings(),
            "configFile": app.store.file().display().to_string()
        })),
        "app:version" => Ok(json!({
            "version": current_version(),
            "electron": "tauri",
            "repo": update::REPO
        })),
        "app:checkUpdate" => update::check(&current_version()).map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
        "app:updateDownload" => {
            let kind = a.s(0);
            let kind = if kind == "portable" || kind == "setup" { kind } else { update::runtime_kind() };
            update::download(&current_version(), &kind).map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
        }
        "app:updateCancel" => Ok(json!(update::cancel())),
        "app:updateInstall" => {
            let file = a.s(0);
            let ok = update::install(&file)?;
            if ok {
                app.quitting.store(true, std::sync::atomic::Ordering::Relaxed);
                let h = app.handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(600));
                    h.exit(0);
                });
            }
            Ok(json!(ok))
        }
        "app:updateApply" => {
            let file = a.s(0);
            let ok = update::apply_portable(&file)?;
            if ok {
                app.quitting.store(true, std::sync::atomic::Ordering::Relaxed);
                let h = app.handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(800));
                    h.exit(0);
                });
            }
            Ok(json!(ok))
        }
        "app:updateReveal" => Ok(json!(update::reveal(&a.s(0))?)),
        "app:openDownloadDir" => Ok(json!(update::open_download_dir()?)),

        // ---------------------------------------------------------- 外壳
        "shell:openExternal" => Ok(json!(host::open_external(&a.s(0))?)),
        "shell:openPath" => Ok(json!(host::open_path(&a.s(0)))),
        "shell:showItem" => Ok(json!(host::show_item(&a.s(0)))),
        "file:saveText" => {
            let p = a.obj(0);
            let name = p.get("defaultName").and_then(|v| v.as_str()).unwrap_or("output.txt").to_string();
            let content = p.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mut filters: Vec<(String, Vec<String>)> = Vec::new();
            if let Some(arr) = p.get("filters").and_then(|v| v.as_array()) {
                for f in arr {
                    let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("文件").to_string();
                    let exts: Vec<String> = f
                        .get("extensions")
                        .and_then(|v| v.as_array())
                        .map(|e| e.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                        .unwrap_or_default();
                    filters.push((name, exts));
                }
            }
            if filters.is_empty() {
                filters.push(("文本文件".into(), vec!["txt".into(), "log".into()]));
                filters.push(("全部文件".into(), vec!["*".into()]));
            }
            match host::save_text(&name, &content, &filters) {
                Some(p) => Ok(json!({"canceled": false, "path": p.display().to_string()})),
                None => Ok(json!({"canceled": true})),
            }
        }

        // ---------------------------------------------------------- adb
        "adb:version" => Ok(serde_json::to_value(devices::version(&app.adb)).unwrap_or(Value::Null)),
        "adb:restart" => {
            app.adb.restart_server();
            Ok(serde_json::to_value(devices::version(&app.adb)).unwrap_or(Value::Null))
        }
        "adb:pickPath" => {
            let Some(p) = host::pick_file("选择 adb.exe", &["exe"]) else {
                return Ok(json!({"canceled": true}));
            };
            let text = p.display().to_string();
            app.adb.set_manual(p.clone())?;
            app.store.set_adb_path(&text);
            adbm_core::transfer::set_adb_path(&text);
            app.adb.start_server();
            Ok(json!({
                "canceled": false,
                "path": text,
                "version": serde_json::to_value(devices::version(&app.adb)).unwrap_or(Value::Null),
                "adb": adb_info(app)
            }))
        }
        "adb:resetPath" => {
            app.store.set_adb_path("");
            let bundled = adbm_core::bundled_dir().unwrap_or_default();
            let (path, source, _) = toolchain::resolve_pick("", &bundled);
            app.adb.set(path.clone(), &source);
            adbm_core::transfer::set_adb_path(&path.map(|p| p.display().to_string()).unwrap_or_default());
            app.adb.kill_server();
            app.adb.start_server();
            Ok(json!({
                "path": app.adb.path().map(|p| p.display().to_string()).unwrap_or_default(),
                "adb": adb_info(app),
                "version": serde_json::to_value(devices::version(&app.adb)).unwrap_or(Value::Null)
            }))
        }

        // ---------------------------------------------------------- 设备
        "devices:list" => Ok(serde_json::to_value(devices::list_devices(&app.adb).devices).unwrap_or(Value::Null)),
        "device:info" => adbm_core::adb::info::device_info(&app.adb, &a.s(0))
            .map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
        "device:reboot" => {
            let r = devices::reboot(&app.adb, &a.s(0), &a.s(1));
            Ok(json!({"message": format!("{}{}", r.stdout, r.stderr).trim()}))
        }
        "device:latency" => Ok(serde_json::to_value(devices::latency(&app.adb, &a.s(0))).unwrap_or(Value::Null)),

        // ---------------------------------------------------------- 无线调试
        "wireless:scan" => Ok(serde_json::to_value(wireless::scan(&app.adb)).unwrap_or(Value::Null)),
        "wireless:pair" => {
            let p = a.obj(0);
            let host_s = p.get("host").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = p
                .get("port")
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let pair_port = p
                .get("pairPort")
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let code = p.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
            Ok(serde_json::to_value(wireless::pair(&app.adb, &host_s, &port, &code, &pair_port)).unwrap_or(Value::Null))
        }
        "wireless:connect" => {
            let p = a.obj(0);
            let host_s = p.get("host").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = p
                .get("port")
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let label = p.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let r = wireless::connect(&app.adb, &host_s, &port, &label, &app.store);
            if r.success {
                app.store.upsert_wireless(&json!({
                    "host": host_s, "port": port, "label": label,
                    "lastConnected": chrono::Local::now().timestamp_millis(),
                    "autoReconnect": true
                }));
            }
            app.store.add_history(json!({
                "host": host_s, "port": port, "target": r.target,
                "success": r.success, "reason": r.reason, "label": label
            }));
            Ok(serde_json::to_value(r).unwrap_or(Value::Null))
        }
        "wireless:disconnect" => {
            let p = a.obj(0);
            let host_s = p.get("host").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = p
                .get("port")
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            Ok(serde_json::to_value(wireless::disconnect(&app.adb, &host_s, &port)).unwrap_or(Value::Null))
        }
        "wireless:enableTcpip" => {
            let port = a.int(1).clamp(1, 65535) as u16;
            Ok(serde_json::to_value(wireless::enable_tcpip(&app.adb, &a.s(0), port)).unwrap_or(Value::Null))
        }
        "wireless:list" => Ok(serde_json::to_value(app.store.wireless()).unwrap_or(Value::Null)),
        "wireless:save" => Ok(serde_json::to_value(app.store.upsert_wireless(&a.raw(0).cloned().unwrap_or(Value::Null))).unwrap_or(Value::Null)),
        "wireless:remove" => Ok(serde_json::to_value(app.store.remove_wireless(&a.s(0))).unwrap_or(Value::Null)),
        "wireless:touch" => {
            app.store.touch_wireless(&a.s(0), &a.obj(1));
            Ok(Value::Null)
        }
        "wireless:label" => {
            app.store.label_wireless(&a.s(0), &a.obj(1));
            Ok(Value::Null)
        }
        "wireless:history" => Ok(serde_json::to_value(app.store.history()).unwrap_or(Value::Null)),
        "wireless:clearHistory" => {
            app.store.clear_history();
            Ok(Value::Null)
        }

        // ---------------------------------------------------------- 设置 / 诊断
        "settings:get" => Ok(serde_json::to_value(app.store.settings()).unwrap_or(Value::Null)),
        "settings:set" => {
            let key = a.s(0);
            if key.contains(':') || key.is_empty() {
                return Err("设置项名称不合法".into());
            }
            app.store.set_setting(&key, a.raw(1).cloned().unwrap_or(Value::Null));
            Ok(serde_json::to_value(app.store.setting(&key)).unwrap_or(Value::Null))
        }
        "diag:run" => {
            let manual = app.store.snapshot().adb_path;
            let bundled = adbm_core::bundled_dir().unwrap_or_default();
            Ok(serde_json::to_value(devices::diagnose(&app.adb, &manual, &bundled)).unwrap_or(Value::Null))
        }
        "diag:log" => Ok(serde_json::to_value(app.adb.log()).unwrap_or(Value::Null)),
        "diag:logClear" => {
            app.adb.clear_log();
            Ok(json!([]))
        }
        "diag:replay" => app.adb.replay(a.int(0) as u64).map(|r| serde_json::to_value(r).unwrap_or(Value::Null)),

        // ---------------------------------------------------------- 全局快捷键
        "hotkey:defs" => Ok(json!({
            "enabled": hotkey::enabled(app),
            "bindings": hotkey::bindings(app),
            "defs": hotkey::definitions()
        })),
        "hotkey:setEnabled" => {
            let on = a.b(0);
            app.store.set_setting("hotkeysEnabled", json!(on));
            Ok(hotkey::apply(app))
        }
        "hotkey:setBinding" => {
            let action = a.s(0);
            let acc = a.s(1).trim().to_string();
            let known = hotkey::DEFS.iter().any(|d| d.key == action);
            if !known {
                return Err(format!("未知的快捷键动作：{}", action));
            }
            if acc.is_empty() {
                return Err("快捷键不能为空".into());
            }
            let mut all = hotkey::bindings(app);
            all.insert(action.clone(), Value::String(acc));
            app.store.set_setting("hotkeys", Value::Object(all));
            let mut out = hotkey::apply(app);
            if let Some(obj) = out.as_object_mut() {
                obj.insert("action".into(), Value::String(action));
            }
            Ok(out)
        }
        "hotkey:reset" => {
            app.store.set_setting("hotkeys", json!({}));
            Ok(hotkey::apply(app))
        }

        // ---------------------------------------------------------- 自定义命令
        "cmd:list" => Ok(serde_json::to_value(app.store.setting("customCmds")).unwrap_or(json!([]))),
        "cmd:save" => {
            let list = a.arr(0);
            let mut clean: Vec<Value> = Vec::new();
            for (i, x) in list.into_iter().take(100).enumerate() {
                let Some(o) = x.as_object() else { continue };
                let name = o.get("name").and_then(|v| v.as_str()).unwrap_or("").chars().take(60).collect::<String>();
                let cmd = o.get("cmd").and_then(|v| v.as_str()).unwrap_or("").chars().take(2000).collect::<String>();
                if name.is_empty() || cmd.is_empty() {
                    continue;
                }
                let id = o
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("{}{}", chrono::Local::now().timestamp_millis(), i));
                let scope = if o.get("scope").and_then(|v| v.as_str()) == Some("adb") { "adb" } else { "shell" };
                clean.push(json!({"id": id, "name": name, "cmd": cmd, "scope": scope}));
            }
            app.store.set_setting("customCmds", Value::Array(clean.clone()));
            Ok(Value::Array(clean))
        }

        // ---------------------------------------------------------- 托盘
        "tray:setCurrent" => {
            *app.tray_current.lock().unwrap() = a.s(0);
            tray::refresh(app, &app.tray_devices.lock().unwrap().clone());
            Ok(json!(true))
        }
        "tray:setEnabled" => {
            let on = a.b(0);
            app.store.set_setting("trayEnabled", json!(on));
            app.tray_enabled.store(on, std::sync::atomic::Ordering::Relaxed);
            if on {
                tray::create(app);
            } else {
                tray::destroy(app);
                app.show_window();
            }
            Ok(json!(true))
        }

        // ---------------------------------------------------------- 本机目录
        "lf:home" => Ok(host::shell_folders()),

        _ => { known = false; return Err(String::new()) }
    }
    })();
    if !known { return None }
    Some(r)
}

/// 给外部（如快捷键动作）复用的常量
#[allow(dead_code)]
pub const HIDDEN_WINDOW_HINT: &str = "窗口隐藏到托盘后，用托盘图标或快捷键唤回";

#[allow(dead_code)]
pub fn _warm_shot_dir(app: &Arc<App>) {
    let _ = paths::ensure_dir(&host::shot_dir(app));
    let _ = RunOpts::t(1000).quiet();
}
