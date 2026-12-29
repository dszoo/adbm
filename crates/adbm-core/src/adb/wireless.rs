//! 无线调试：配对 / 直连 / 局域网扫描 / USB 转无线 / 失败原因归类

use crate::adb::devices::{self, Device};
use crate::runner::{Adb, RunOpts};
use crate::store::Store;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
pub struct ScanResult {
    pub services: Vec<devices::MdnsService>,
    pub raw: String,
}

#[derive(Serialize)]
pub struct PairResult {
    pub success: bool,
    pub raw: String,
    pub target: String,
}

#[derive(Serialize)]
pub struct ConnectResult {
    pub success: bool,
    pub raw: String,
    pub target: String,
    pub reason: String,
    pub state: String,
}

#[derive(Serialize)]
pub struct DisconnectResult {
    pub raw: String,
}

#[derive(Serialize)]
pub struct TcpipResult {
    pub raw: String,
    pub ip: String,
    pub target: String,
}

fn target_of(host: &str, port: &str) -> String {
    if port.trim().is_empty() {
        host.trim().to_string()
    } else {
        format!("{}:{}", host.trim(), port.trim())
    }
}

pub fn scan(adb: &Adb) -> ScanResult {
    let _ = adb.run(&adb.args(&["mdns", "check"]), RunOpts::t(6000).quiet());
    let r = adb.run(&adb.args(&["mdns", "services"]), RunOpts::t(12_000));
    let raw = format!("{}{}", r.stdout, r.stderr);
    ScanResult { services: devices::parse_mdns(&raw), raw }
}

pub fn pair(adb: &Adb, host: &str, port: &str, code: &str, _pair_port: &str) -> PairResult {
    let target = target_of(host, port);
    let args: Vec<String> = vec!["pair".into(), target.clone(), code.trim().to_string()];
    let r = adb.run(&args, RunOpts::t(45_000));
    let raw = r.all();
    PairResult { success: raw.contains("Successfully paired") || raw.contains("Successfully"), raw, target }
}

/// 把 adb 原始报错翻成人话
pub fn classify_conn_error(raw: &str) -> String {
    let s = raw.to_lowercase();
    if s.trim().is_empty() {
        return "连接失败（无输出），确认手机和电脑在同一 Wi-Fi".into();
    }
    let has = |k: &str| s.contains(k);
    if has("no route to host") || has("network is unreachable") || has("unreachable") {
        return "网络不可达：手机 IP 变了，或不在同一网段".into();
    }
    if has("connection refused") {
        return "端口拒绝连接：手机的「无线调试」被关掉或重启过，端口会变，请重新配对".into();
    }
    if has("timed out") || has("timeout") {
        return "连接超时：可能不在同一 Wi-Fi，或被防火墙/公司网络隔离".into();
    }
    if has("failed to authenticate") || has("unauthorized") || has("authentication") {
        return "认证失败：需要在手机上确认授权，或重新配对".into();
    }
    if has("cannot resolve host") || has("unknown host") || has("bad address") {
        return "IP 写错了或主机名解析不了".into();
    }
    if has("already connected") {
        return "已经连上了".into();
    }
    if has("protocol fault") || has("offline") {
        return "协议异常：先 adb kill-server 再试".into();
    }
    if has("not found") {
        return "设备没找到：先确认手机在线".into();
    }
    raw.trim().lines().last().unwrap_or("").chars().take(140).collect()
}

fn wait_device_state(adb: &Adb, target: &str, tries: i32, gap_ms: u64) -> String {
    for i in 0..tries {
        let dl = devices::list_devices(adb);
        if let Some(d) = dl.devices.iter().find(|d| d.serial == target) {
            if !d.state.is_empty() {
                return d.state.clone();
            }
        }
        if i < tries - 1 {
            std::thread::sleep(std::time::Duration::from_millis(gap_ms));
        }
    }
    String::new()
}

pub fn connect(adb: &Adb, host: &str, port: &str, label: &str, store: &Store) -> ConnectResult {
    let target = target_of(host, port);
    let args: Vec<String> = vec!["connect".into(), target.clone()];
    let r = adb.run(&args, RunOpts::t(25_000));
    let raw = r.all();
    let lower = raw.to_lowercase();

    let looks_ok = lower.contains("connected to")
        && !["failed", "cannot", "unable", "refused", "timed out"].iter().any(|k| lower.contains(k));

    let mut success = looks_ok;
    let mut reason = if looks_ok { String::new() } else { classify_conn_error(&raw) };

    // adb 会先回 connected，握手没成时设备其实是 offline / unauthorized
    if success {
        let state = wait_device_state(adb, &target, 4, 350);
        match state.as_str() {
            "device" => {}
            "offline" => {
                success = false;
                reason = "端口通了但设备 offline：手机端没完成握手，重开一次「无线调试」再连".into();
            }
            "unauthorized" => {
                success = false;
                reason = "端口通了但未授权：看手机屏幕点「允许」".into();
            }
            _ => {
                success = false;
                reason = "adb 回已连接，但设备没出现在列表里：多半是端口过期了，重开「无线调试」".into();
            }
        }
    }

    // 连接历史
    store.add_history(json!({
        "ts": chrono::Local::now().timestamp_millis(),
        "target": target,
        "host": host,
        "port": port,
        "success": success,
        "reason": reason,
        "label": label
    }));

    if success {
        store.upsert_wireless(&json!({
            "host": host,
            "port": port,
            "label": label,
            "lastConnected": chrono::Local::now().timestamp_millis(),
            "autoReconnect": true
        }));
    }

    ConnectResult {
        success,
        raw,
        target,
        reason,
        state: if success { "device".into() } else { String::new() },
    }
}

pub fn disconnect(adb: &Adb, host: &str, port: &str) -> DisconnectResult {
    let target = target_of(host, port);
    let mut args: Vec<String> = vec!["disconnect".into()];
    if !target.is_empty() {
        args.push(target);
    }
    let r = adb.run(&args, RunOpts::t(15_000));
    DisconnectResult { raw: r.all() }
}

/// 把 USB 设备切成无线模式，返回 ip:port
pub fn enable_tcpip(adb: &Adb, serial: &str, port: u16) -> TcpipResult {
    let args: Vec<String> = vec![
        "-s".into(),
        serial.into(),
        "tcpip".into(),
        port.to_string(),
    ];
    let r = adb.run(&args, RunOpts::t(20_000));
    let ipout = adb.shell_text(
        serial,
        "ip -f inet addr show wlan0 2>/dev/null || ifconfig wlan0",
        RunOpts::t(8000),
    );
    let ip = ipout
        .split_whitespace()
        .skip_while(|t| *t != "inet")
        .nth(1)
        .map(|s| s.split('/').next().unwrap_or(s).to_string())
        .unwrap_or_default();
    TcpipResult {
        raw: r.all(),
        target: if ip.is_empty() { String::new() } else { format!("{}:{}", ip, port) },
        ip,
    }
}

/// 断线退避重连的间隔序列：1s → 2s → 5s → 10s → 20s → 30s
pub fn backoff_ms(attempt: u32) -> u64 {
    match attempt {
        0 => 1000,
        1 => 2000,
        2 => 5000,
        3 => 10_000,
        4 => 20_000,
        _ => 30_000,
    }
}

/// 找出「连接成功过、现在掉线」的已存设备，供主循环退避重连
pub fn reconnect_targets(store: &Store, list: &[Device]) -> Vec<Value> {
    let settings = store.settings();
    let auto = settings.get("autoReconnect").and_then(|v| v.as_bool()).unwrap_or(true);
    if !auto {
        return Vec::new();
    }
    let mut out = Vec::new();
    for w in store.wireless() {
        let host = w.get("host").and_then(|x| x.as_str()).unwrap_or("");
        let port = w
            .get("port")
            .map(|x| match x {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => String::new(),
            })
            .unwrap_or_default();
        if host.is_empty() || port.is_empty() {
            continue;
        }
        let target = format!("{}:{}", host, port);
        let alive = list.iter().any(|d| d.serial == target && d.state == "device");
        let auto_this = w.get("autoReconnect").and_then(|x| x.as_bool()).unwrap_or(true);
        if !alive && auto_this {
            out.push(w);
        }
    }
    out
}
