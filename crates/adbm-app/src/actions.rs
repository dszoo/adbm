//! 后台动作：设备轮询、断线自动重连、快捷键动作。

use crate::state::App;
use adbm_core::adb::devices::{list_devices, Device};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct RetryState {
    attempt: u32,
    busy: bool,
}

static RETRY: Mutex<Option<HashMap<String, RetryState>>> = Mutex::new(None);

fn retry_map() -> std::sync::MutexGuard<'static, Option<HashMap<String, RetryState>>> {
    RETRY.lock().unwrap()
}

const RETRY_DELAYS: [u64; 6] = [1000, 2000, 5000, 10000, 20000, 30000];

fn addr_of(w: &serde_json::Value) -> String {
    let host = w.get("host").and_then(|v| v.as_str()).unwrap_or("");
    let port = w
        .get("port")
        .map(|v| match v {
            serde_json::Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    format!("{}:{}", host, port)
}

fn online_of(devices: &[Device], addr: &str) -> bool {
    devices
        .iter()
        .any(|d| (d.addr == addr || d.serial == addr) && d.state == "device")
}

pub fn poll_devices(app: &Arc<App>, force: bool) {
    let list = list_devices(&app.adb);
    let devices = list.devices;
    let sig: String = devices
        .iter()
        .map(|d| format!("{}|{}|{}", d.serial, d.state, d.model))
        .collect::<Vec<_>>()
        .join(";");
    {
        let mut last = LAST_SIG.lock().unwrap();
        if force || *last != sig {
            *last = sig;
            *app.tray_devices.lock().unwrap() = devices.clone();
            crate::tray::refresh(app, &devices);
            app.emit("devices:changed", &devices);
        }
    }
    maintain_reconnect(app, &devices);
    sweep_new_devices(app, &devices);
}

/// 设备刚连上时清一次设备上的残留临时文件（截图 / 录屏 / UI dump / 诊断文件）
fn sweep_new_devices(app: &Arc<App>, devices: &[Device]) {
    {
        let mut g = SWEPT.lock().unwrap();
        let set = g.get_or_insert_with(std::collections::HashSet::new);
        // 下线的设备从集合里摘掉，重新连上再扫一次
        set.retain(|s| devices.iter().any(|d| &d.serial == s && d.state == "device"));
    }
    for d in devices {
        if d.state != "device" {
            continue;
        }
        let fresh = {
            let mut g = SWEPT.lock().unwrap();
            g.get_or_insert_with(std::collections::HashSet::new).insert(d.serial.clone())
        };
        if !fresh {
            continue;
        }
        let a = app.clone();
        let serial = d.serial.clone();
        std::thread::spawn(move || {
            let _ = adbm_core::adb::misc::sweep_residue(&a.adb, &serial);
        });
    }
}


fn maintain_reconnect(app: &Arc<App>, devices: &[Device]) {
    let want = app.store.setting("autoReconnect").as_bool().unwrap_or(true);
    let list = app.store.wireless();
    for w in list {
        let addr = addr_of(&w);
        if addr == ":" {
            continue;
        }
        let (attempt, busy) = {
            let mut g = retry_map();
            let map = g.get_or_insert_with(HashMap::new);
            let st = map.entry(addr.clone()).or_default();
            (st.attempt, st.busy)
        };
        if online_of(devices, &addr) {
            let was = {
                let mut g = retry_map();
                let map = g.get_or_insert_with(HashMap::new);
                let st = map.entry(addr.clone()).or_default();
                let was = st.attempt;
                st.attempt = 0;
                st.busy = false;
                was
            };
            if was > 0 {
                app.emit("retry:state", json!({"addr": addr, "attempt": 0}));
            }
            continue;
        }
        let auto = w.get("autoReconnect").and_then(|v| v.as_bool()).unwrap_or(true);
        if !want || !auto || busy || attempt > 0 {
            continue;
        }
        let host = w.get("host").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let port = w
            .get("port")
            .map(|v| match v {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default();
        let label = w.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let a = app.clone();
        {
            let mut g = retry_map();
            let map = g.get_or_insert_with(HashMap::new);
            let st = map.entry(addr.clone()).or_default();
            st.busy = true;
        }
        std::thread::spawn(move || retry_loop(a, host, port, label, addr));
    }
}

fn retry_loop(app: Arc<App>, host: String, port: String, label: String, addr: String) {
    let mut attempt: u32 = 0;
    loop {
        let wait = RETRY_DELAYS[(attempt as usize).min(RETRY_DELAYS.len() - 1)];
        std::thread::sleep(std::time::Duration::from_millis(wait));
        attempt += 1;
        {
            let mut g = retry_map();
            let map = g.get_or_insert_with(HashMap::new);
            if let Some(st) = map.get_mut(&addr) {
                st.attempt = attempt;
            }
        }
        app.emit("retry:state", json!({"addr": addr, "attempt": attempt}));
        let r = adbm_core::adb::wireless::connect(&app.adb, &host, &port, &label, &app.store);
        if r.success || attempt == 1 {
            app.store.add_history(json!({
                "host": host, "port": port, "target": addr,
                "success": r.success, "reason": r.reason, "label": label
            }));
        }
        if r.success {
            {
                let mut g = retry_map();
                let map = g.get_or_insert_with(HashMap::new);
                if let Some(st) = map.get_mut(&addr) {
                    st.attempt = 0;
                    st.busy = false;
                }
            }
            app.emit("retry:state", json!({"addr": addr, "attempt": 0}));
            let name = if label.is_empty() { addr.clone() } else { label.clone() };
            app.notify(&format!("已自动重连 {}", name), "success");
            poll_devices(&app, true);
            return;
        }
    }
}

pub fn start_poller(app: &Arc<App>) {
    let a = app.clone();
    std::thread::spawn(move || loop {
        poll_devices(&a, false);
        std::thread::sleep(std::time::Duration::from_millis(2000));
    });
}

/// 启动时一次性重连（不等退避）
pub fn auto_reconnect_once(app: &Arc<App>) {
    let a = app.clone();
    std::thread::spawn(move || {
        let list = a.store.wireless();
        for w in list {
            let auto = w.get("autoReconnect").and_then(|v| v.as_bool()).unwrap_or(true);
            if !auto {
                continue;
            }
            let host = w.get("host").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = w
                .get("port")
                .map(|v| match v {
                    serde_json::Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            let label = w.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let addr = addr_of(&w);
            let r = adbm_core::adb::wireless::connect(&a.adb, &host, &port, &label, &a.store);
            a.store.add_history(json!({
                "host": host, "port": port, "target": addr,
                "success": r.success, "reason": r.reason, "label": label
            }));
            if r.success {
                let name = if label.is_empty() { addr.clone() } else { label.clone() };
                a.notify(&format!("已自动重连 {}", name), "success");
            }
        }
        poll_devices(&a, true);
    });
}

// ---------------------------------------------------------------- 快捷键动作

pub fn run(app: &Arc<App>, action: &str) {
    match action {
        "show" => toggle_window(app),
        "capture" => {
            let a = app.clone();
            std::thread::spawn(move || capture_in_background(&a));
        }
        "refresh" => {
            let a = app.clone();
            std::thread::spawn(move || {
                poll_devices(&a, true);
                a.notify("设备列表已刷新", "success");
            });
        }
        _ => {}
    }
}

fn toggle_window(app: &Arc<App>) {
    if !app.tray_enabled() {
        app.show_window();
        return;
    }
    if let Some(w) = app.main_window() {
        let visible = w.is_visible().unwrap_or(false);
        let focused = w.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = w.hide();
            return;
        }
    }
    app.show_window();
}

fn capture_in_background(app: &Arc<App>) {
    let serial = app.tray_current.lock().unwrap().clone();
    if serial.is_empty() {
        app.notify("还没有选中设备，无法截图", "error");
        return;
    }
    match crate::host::capture_to_shot(app, &serial) {
        Ok(v) => {
            let name = v
                .get("path")
                .and_then(|p| p.as_str())
                .map(|p| p.rsplit('\\').next().unwrap_or(p).to_string())
                .unwrap_or_default();
            app.notify(&format!("截图已保存：{}", name), "success");
        }
        Err(e) => app.notify(&format!("截图失败：{}", e), "error"),
    }
}

/// 设备列表签名：变化才推给界面
static LAST_SIG: Mutex<String> = Mutex::new(String::new());
/// 已经清扫过残留的设备（同一台只扫一次，断开重连再扫）
static SWEPT: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
