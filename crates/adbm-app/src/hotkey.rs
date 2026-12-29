//! 全局快捷键：注册到系统（窗口隐藏也能触发），绑定与开关读 settings。

use crate::state::App;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Serialize, Clone)]
pub struct Def {
    pub key: &'static str,
    pub label: &'static str,
    #[serde(rename = "def")]
    pub default: &'static str,
}

pub const DEFS: [Def; 3] = [
    Def { key: "show", label: "显示 / 隐藏窗口", default: "CommandOrControl+Alt+H" },
    Def { key: "capture", label: "一键截图", default: "CommandOrControl+Alt+S" },
    Def { key: "refresh", label: "刷新设备", default: "CommandOrControl+Alt+R" },
];

#[derive(Default)]
pub struct State {
    pub registered: Vec<String>,
    pub errors: Vec<String>,
}

pub fn definitions() -> Vec<Value> {
    DEFS.iter()
        .map(|d| json!({"key": d.key, "label": d.label, "def": d.default}))
        .collect()
}

pub fn bindings(app: &Arc<App>) -> serde_json::Map<String, Value> {
    let saved = app.store.setting("hotkeys");
    let obj = saved.as_object().cloned().unwrap_or_default();
    let mut out = serde_json::Map::new();
    for d in DEFS.iter() {
        let v = obj.get(d.key).and_then(|x| x.as_str()).map(|s| s.to_string()).unwrap_or_else(|| d.default.to_string());
        out.insert(d.key.to_string(), Value::String(v));
    }
    out
}

pub fn enabled(app: &Arc<App>) -> bool {
    app.store.setting("hotkeysEnabled").as_bool().unwrap_or(true)
}

fn vk_of(name: &str) -> Option<u32> {
    let n = name.trim().to_lowercase();
    if n.len() == 1 {
        let c = n.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            return Some(c.to_ascii_uppercase() as u32);
        }
        if c.is_ascii_digit() {
            return Some(c as u32);
        }
    }
    if n.len() >= 2 && n.starts_with('f') {
        if let Ok(k) = n[1..].parse::<u32>() {
            if (1..=24).contains(&k) {
                return Some(0x70 + k - 1);
            }
        }
    }
    let v = match n.as_str() {
        "space" => 0x20,
        "tab" => 0x09,
        "escape" | "esc" => 0x1B,
        "backspace" => 0x08,
        "enter" | "return" => 0x0D,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "prior" => 0x21,
        "pagedown" | "next" => 0x22,
        "up" => 0x26,
        "down" => 0x28,
        "left" => 0x25,
        "right" => 0x27,
        "printscreen" => 0x2C,
        "plus" => 0xBB,
        "minus" => 0xBD,
        "comma" => 0xBC,
        "period" => 0xBE,
        "slash" => 0xBF,
        "backslash" => 0xDC,
        "quote" => 0xDE,
        "semicolon" => 0xBA,
        "backquote" => 0xC0,
        "bracketleft" => 0xDB,
        "bracketright" => 0xDD,
        _ => return None,
    };
    Some(v)
}

/// "CommandOrControl+Alt+H" → (mods, vk)
pub fn parse(acc: &str) -> Option<(u32, u32)> {
    let mut mods = 0u32;
    let mut key: Option<u32> = None;
    for part in acc.split('+').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let low = part.to_lowercase();
        match low.as_str() {
            "commandorcontrol" | "cmdorctrl" | "command" | "cmd" | "control" | "ctrl" => mods |= 0x0002,
            "alt" | "option" => mods |= 0x0001,
            "shift" => mods |= 0x0004,
            "super" | "meta" | "win" | "windows" => mods |= 0x0008,
            _ => {
                let vk = vk_of(part)?;
                if key.is_some() {
                    return None;
                }
                key = Some(vk);
            }
        }
    }
    let vk = key?;
    if mods == 0 {
        return None;
    }
    Some((mods, vk))
}

enum Cmd {
    Apply { list: Vec<(i32, String, String)>, reply: Sender<Vec<Value>> },
    Stop,
}

static TX: OnceLock<Mutex<Option<Sender<Cmd>>>> = OnceLock::new();

fn tx() -> &'static Mutex<Option<Sender<Cmd>>> {
    TX.get_or_init(|| Mutex::new(None))
}

fn run_thread(app: Arc<App>, rx: std::sync::mpsc::Receiver<Cmd>) {
    let mut ids: Vec<i32> = Vec::new();
    let mut map: std::collections::HashMap<i32, String> = std::collections::HashMap::new();
    loop {
        // 先收命令
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                Cmd::Stop => {
                    for id in ids.drain(..) {
                        unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::UnregisterHotKey(std::ptr::null_mut(), id) };
                    }
                    map.clear();
                }
                Cmd::Apply { list, reply } => {
                    for id in ids.drain(..) {
                        unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::UnregisterHotKey(std::ptr::null_mut(), id) };
                    }
                    map.clear();
                    let mut conflicts = Vec::new();
                    for (id, action, acc) in list {
                        match parse(&acc) {
                            Some((mods, vk)) => {
                                let okreg = unsafe {
                                    windows_sys::Win32::UI::Input::KeyboardAndMouse::RegisterHotKey(
                                        std::ptr::null_mut(),
                                        id as i32,
                                        mods | 0x4000,
                                        vk,
                                    )
                                };
                                if okreg != 0 {
                                    ids.push(id);
                                    map.insert(id, action);
                                } else {
                                    conflicts.push(json!({"action": action, "accelerator": acc}));
                                }
                            }
                            None => conflicts.push(json!({"action": action, "accelerator": acc})),
                        }
                    }
                    let _ = reply.send(conflicts);
                }
            }
        }
        // 再抽消息
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::*;
            let mut msg: MSG = std::mem::zeroed();
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                if msg.message == WM_HOTKEY {
                    let id = msg.wParam as i32;
                    if let Some(action) = map.get(&id).cloned() {
                        crate::actions::run(&app, &action);
                    }
                }
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
}

/// 启动控制线程（只起一次）
pub fn start(app: &Arc<App>) {
    let (txs, rxs) = channel();
    *tx().lock().unwrap() = Some(txs);
    let a = app.clone();
    std::thread::spawn(move || run_thread(a, rxs));
}

/// 按当前设置重新注册，回 { ok, conflicts }
pub fn apply(app: &Arc<App>) -> Value {
    let a = app.clone();
    let Some(sender) = tx().lock().unwrap().clone() else {
        return json!({"ok": true, "conflicts": []});
    };
    let mut list: Vec<(i32, String, String)> = Vec::new();
    if enabled(app) {
        let b = bindings(app);
        for (i, d) in DEFS.iter().enumerate() {
            if let Some(acc) = b.get(d.key).and_then(|v| v.as_str()) {
                if !acc.trim().is_empty() {
                    list.push((1000 + i as i32, d.key.to_string(), acc.to_string()));
                }
            }
        }
    }
    let (rtx, rrx) = channel();
    if sender.send(Cmd::Apply { list, reply: rtx }).is_err() {
        return json!({"ok": true, "conflicts": []});
    }
    let conflicts = rrx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_default();
    let mut st = a.hotkeys.lock().unwrap();
    st.registered = conflicts.is_empty().then(|| Vec::new()).unwrap_or_default();
    st.errors.clear();
    json!({"ok": true, "conflicts": conflicts})
}

pub fn stop() {
    if let Some(s) = tx().lock().unwrap().clone() {
        let _ = s.send(Cmd::Stop);
    }
}
