//! 全局运行态：配置、adb 单例、logcat 进程表、托盘与快捷键状态。

use adbm_core::runner::Adb;
use adbm_core::store::Store;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

pub struct Logcat {
    pub child: Child,
    #[allow(dead_code)]
    pub token: Value,
    #[allow(dead_code)]
    pub serial: String,
}

pub struct App {
    pub handle: AppHandle,
    pub store: Store,
    pub adb: Adb,
    pub logcat: Mutex<HashMap<String, Logcat>>,
    pub tray_current: Mutex<String>,
    pub tray_devices: Mutex<Vec<adbm_core::adb::devices::Device>>,
    pub tray_enabled: AtomicBool,
    pub hotkeys: Mutex<crate::hotkey::State>,
    pub embed: Mutex<Option<crate::embed::Host>>,
    pub native: Mutex<Option<crate::native::NativeMirror>>,
    pub quitting: AtomicBool,
    #[allow(dead_code)]
    pub scrcpy_tick: AtomicU64,
}

impl App {
    pub fn new(handle: AppHandle) -> Arc<Self> {
        let store = Store::open(adbm_core::paths::settings_file());
        let manual = store.snapshot().adb_path;
        let bundled = adbm_core::bundled_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
        let (path, source, cands) = adbm_core::toolchain::resolve_pick(&manual, &bundled);
        let adb = Adb::new(path.clone(), &source);
        let _ = cands;
        let tray_enabled = store.setting("trayEnabled").as_bool().unwrap_or(true);
        Arc::new(App {
            handle,
            store,
            adb,
            logcat: Mutex::new(HashMap::new()),
            tray_current: Mutex::new(String::new()),
            tray_devices: Mutex::new(Vec::new()),
            tray_enabled: AtomicBool::new(tray_enabled),
            hotkeys: Mutex::new(crate::hotkey::State::default()),
            embed: Mutex::new(None),
            native: Mutex::new(None),
            quitting: AtomicBool::new(false),
            scrcpy_tick: AtomicU64::new(0),
        })
    }

    /// 推一条事件给渲染层：统一走 adbm:event，前端按 channel 分发
    pub fn emit(&self, channel: &str, payload: impl Serialize) {
        let v = match serde_json::to_value(payload) {
            Ok(v) => v,
            Err(_) => return,
        };
        let _ = self.handle.emit("adbm:event", json!({"channel": channel, "payload": v}));
    }

    pub fn notify(&self, text: &str, kind: &str) {
        self.emit("notify", json!({"text": text, "type": kind}));
    }

    pub fn tray_enabled(&self) -> bool {
        self.tray_enabled.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn main_window(&self) -> Option<tauri::WebviewWindow> {
        self.handle.get_webview_window("main")
    }

    pub fn show_window(&self) {
        if let Some(w) = self.main_window() {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }
}
