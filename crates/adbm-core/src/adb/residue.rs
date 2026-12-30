//! 顽固模拟器残留 & 重复 mDNS 连接的清理判定。
//! 只处理「序列号像模拟器 / 本地存根」且状态不健康的行，正常设备一律不碰。

use crate::adb::devices::{list_devices, Device};
use crate::runner::{Adb, RunOpts};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;

const HEALTHY: [&str; 1] = ["device"];

/// 控制台小工具一律不带窗口跑：本程序是 GUI 子系统，不设这个标志会闪黑框
fn hidden(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    cmd
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Kind {
    pub kind: String,
    pub port: u16,
}

pub fn serial_kind(serial: &str) -> Kind {
    let s = serial.to_string();
    let re_avd = regex::Regex::new(r"^emulator-\d+$").unwrap();
    if re_avd.is_match(&s) {
        return Kind { kind: "avd".into(), port: s.split('-').nth(1).and_then(|x| x.parse().ok()).unwrap_or(0) };
    }
    if regex::Regex::new(r"(?i)adb[-_]?tls[-_]?connect").unwrap().is_match(&s) {
        return Kind { kind: "mdns".into(), port: 0 };
    }
    let loop_re = regex::Regex::new(r"(?i)^(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d+)$").unwrap();
    if let Some(c) = loop_re.captures(&s) {
        return Kind { kind: "local".into(), port: c[1].parse().unwrap_or(0) };
    }
    Kind { kind: String::new(), port: 0 }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Classified {
    pub residual: bool,
    pub kind: String,
    pub port: u16,
    pub state: String,
    pub serial: String,
    pub target: String,
    pub reason: String,
}

pub fn classify(d: &Device) -> Classified {
    let sk = serial_kind(&d.serial);
    let state = d.state.clone();
    let residual = !sk.kind.is_empty() && !HEALTHY.contains(&state.as_str());
    let target = if d.addr.is_empty() { d.serial.clone() } else { d.addr.clone() };
    let reason = if sk.kind.is_empty() {
        "序列号不是模拟器或本地存根".to_string()
    } else if HEALTHY.contains(&state.as_str()) {
        "设备正常连接中，不属于残留".to_string()
    } else {
        format!(
            "状态「{}」的{}残留",
            if state.is_empty() { "未知" } else { &state },
            if sk.kind == "avd" { "模拟器" } else { "本地存根" }
        )
    };
    Classified { residual, kind: sk.kind, port: sk.port, state, serial: d.serial.clone(), target, reason }
}

fn assert_residual(adb: &Adb, serial: &str) -> Result<(Device, Classified), String> {
    if serial.trim().is_empty() {
        return Err("缺少设备序列号".into());
    }
    let list = list_devices(adb);
    let d = list
        .devices
        .into_iter()
        .find(|x| x.serial == serial)
        .ok_or_else(|| "这台设备已不在线，可能已被清理".to_string())?;
    let c = classify(&d);
    if !c.residual {
        return Err(format!("{}，已取消操作", c.reason));
    }
    Ok((d, c))
}

fn listening_pids(port: u16) -> Vec<u32> {
    if port == 0 {
        return Vec::new();
    }
    let Ok(out) = hidden(std::process::Command::new("netstat").args(["-ano"])).output() else { return Vec::new() };
    let text = String::from_utf8_lossy(&out.stdout);
    let suffix = format!(":{}", port);
    let mut set = HashSet::new();
    for line in text.lines() {
        if !line.to_uppercase().contains("LISTENING") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 2 || !parts[1].ends_with(&suffix) {
            continue;
        }
        if let Some(pid) = parts.last().and_then(|p| p.parse::<u32>().ok()) {
            if pid > 4 {
                set.insert(pid);
            }
        }
    }
    set.into_iter().collect()
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Proc {
    pub pid: u32,
    pub name: String,
    pub cmd: String,
}

fn emulator_processes() -> Vec<Proc> {
    let cmd = "$ErrorActionPreference='SilentlyContinue';Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(emulator|qemu-system)' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 3";
    let mut ps = std::process::Command::new(crate::runner::powershell());
    ps.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd]);
    let Ok(out) = hidden(&mut ps).output()
    else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let arr = match v {
        Value::Array(a) => a,
        other => vec![other],
    };
    arr.into_iter()
        .filter_map(|p| {
            let pid = p.get("ProcessId").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
            if pid <= 4 {
                return None;
            }
            Some(Proc {
                pid,
                name: p.get("Name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                cmd: p.get("CommandLine").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            })
        })
        .collect()
}

fn avd_name(adb: &Adb, serial: &str) -> String {
    let r = adb.run(
        &vec!["-s".to_string(), serial.to_string(), "emu".to_string(), "avd".to_string(), "name".to_string()],
        RunOpts::t(5000).quiet(),
    );
    r.stdout
        .lines()
        .map(|s| s.trim().to_string())
        .find(|s| !s.is_empty() && !s.eq_ignore_ascii_case("OK") && !s.to_lowercase().starts_with("error"))
        .unwrap_or_default()
}

fn find_targets(adb: &Adb, c: &Classified) -> Vec<Proc> {
    let procs = emulator_processes();
    if procs.is_empty() {
        return Vec::new();
    }
    let mut pids: HashSet<u32> = listening_pids(c.port).into_iter().collect();
    let name = if c.kind == "avd" { avd_name(adb, &c.serial) } else { String::new() };
    let port_re = if c.port > 0 {
        Some(regex::Regex::new(&format!(r"(^|[^0-9]){}([^0-9]|$)", c.port)).unwrap())
    } else {
        None
    };
    for p in &procs {
        let cmd = p.cmd.to_lowercase();
        if !name.is_empty() && cmd.contains(&format!(" {}", name.to_lowercase())) {
            pids.insert(p.pid);
        }
        if let Some(re) = &port_re {
            if re.is_match(&cmd) {
                pids.insert(p.pid);
            }
        }
    }
    let me = std::process::id();
    procs
        .into_iter()
        .filter(|p| pids.contains(&p.pid) && p.pid != me && regex::Regex::new(r"(?i)^(emulator|qemu-system)").unwrap().is_match(&p.name))
        .map(|mut p| {
            p.cmd = p.cmd.chars().take(300).collect();
            p
        })
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub serial: String,
    pub state: String,
    pub kind: String,
    pub reason: String,
    pub target: String,
    pub model: String,
    pub processes: Vec<Proc>,
}

pub fn probe(adb: &Adb, serial: &str) -> Result<Probe, String> {
    let (d, c) = assert_residual(adb, serial)?;
    let processes = if c.kind == "avd" || c.kind == "local" { find_targets(adb, &c) } else { Vec::new() };
    Ok(Probe {
        serial: c.serial,
        state: c.state,
        kind: c.kind,
        reason: c.reason,
        target: c.target,
        model: d.model,
        processes,
    })
}

pub fn close(adb: &Adb, serial: &str) -> Result<Value, String> {
    let (_, c) = assert_residual(adb, serial)?;
    if c.kind == "avd" {
        let r = adb.run(
            &vec!["-s".to_string(), c.serial.clone(), "emu".to_string(), "kill".to_string()],
            RunOpts::t(15_000),
        );
        let out = format!("{}{}", r.stdout, r.stderr).trim().to_string();
        if !r.ok && !regex::Regex::new(r"(?i)device offline|no devices|device not found").unwrap().is_match(&out) {
            return Err(if out.is_empty() { "关闭模拟器失败".into() } else { out });
        }
        return Ok(json!({"mode":"emu-kill","serial":c.serial,"target":c.target,"out":out}));
    }
    let r = adb.run(&vec!["disconnect".to_string(), c.target.clone()], RunOpts::t(15_000));
    Ok(json!({"mode":"disconnect","serial":c.serial,"target":c.target,"out":format!("{}{}", r.stdout, r.stderr).trim()}))
}

pub fn disconnect(adb: &Adb, serial: &str) -> Result<Value, String> {
    let (_, c) = assert_residual(adb, serial)?;
    let r = adb.run(&vec!["disconnect".to_string(), c.target.clone()], RunOpts::t(15_000));
    Ok(json!({"mode":"disconnect","serial":c.serial,"target":c.target,"out":format!("{}{}", r.stdout, r.stderr).trim()}))
}

pub fn force_kill(adb: &Adb, serial: &str) -> Result<Value, String> {
    let (_, c) = assert_residual(adb, serial)?;
    let targets = find_targets(adb, &c);
    let mut killed = Vec::new();
    let mut failed = Vec::new();
    for t in &targets {
        let mut tk = std::process::Command::new("taskkill");
        tk.args(["/PID", &t.pid.to_string(), "/F", "/T"]);
        let out = hidden(&mut tk).output();
        match out {
            Ok(o) if o.status.success() => killed.push(t.clone()),
            Ok(o) => failed.push(json!({
                "pid": t.pid, "name": t.name, "cmd": t.cmd,
                "error": String::from_utf8_lossy(&if o.stderr.is_empty() { &o.stdout } else { &o.stderr }).trim().to_string()
            })),
            Err(e) => failed.push(json!({"pid": t.pid, "name": t.name, "cmd": t.cmd, "error": e.to_string()})),
        }
    }
    let unlinked = disconnect(adb, serial).ok();
    Ok(json!({
        "mode": "force-kill",
        "serial": c.serial,
        "target": c.target,
        "targets": targets,
        "killed": killed,
        "failed": failed,
        "unlinked": unlinked
    }))
}

// ---------------------------------------------------------------- 重复 mDNS 连接

fn dup_mark() -> regex::Regex {
    regex::Regex::new(r"\s\(\d+\)(?=\.)").unwrap()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DupInfo {
    pub duplicate: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serial: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sibling: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

pub fn mdns_duplicate_info(d: Option<&Device>, devices: &[Device]) -> DupInfo {
    let no = |r: &str| DupInfo {
        duplicate: false,
        reason: r.to_string(),
        kind: None,
        serial: None,
        base: None,
        sibling: None,
        state: None,
        model: None,
    };
    let Some(d) = d else { return no("设备不存在") };
    let serial = d.serial.clone();
    if serial_kind(&serial).kind != "mdns" {
        return no("不是 mDNS 无线设备");
    }
    if !dup_mark().is_match(&serial) {
        return no("不是带编号的重复条目");
    }
    let base = dup_mark().replace_all(&serial, "").to_string();
    let online = devices.iter().find(|x| {
        x.serial != serial
            && serial_kind(&x.serial).kind == "mdns"
            && dup_mark().replace_all(&x.serial, "").to_string() == base
            && x.state == "device"
    });
    let Some(sib) = online else {
        return no("没有另一条同名在线连接，断开会让设备彻底掉线，已阻止");
    };
    DupInfo {
        duplicate: true,
        reason: String::new(),
        kind: Some("mdns".into()),
        serial: Some(serial),
        base: Some(base),
        sibling: Some(sib.serial.clone()),
        state: Some(d.state.clone()),
        model: Some(d.model.clone()),
    }
}

fn assert_duplicate(adb: &Adb, serial: &str) -> Result<DupInfo, String> {
    if serial.trim().is_empty() {
        return Err("缺少设备序列号".into());
    }
    let list = list_devices(adb);
    let devices = list.devices;
    let d = devices.iter().find(|x| x.serial == serial);
    if d.is_none() {
        return Err("这条连接已经不在线，可能已被清理".into());
    }
    let info = mdns_duplicate_info(d, &devices);
    if !info.duplicate {
        return Err(if info.reason.is_empty() { "不是可清理的重复连接".into() } else { info.reason.clone() });
    }
    Ok(info)
}

pub fn probe_duplicate(adb: &Adb, serial: &str) -> Result<DupInfo, String> {
    assert_duplicate(adb, serial)
}

pub fn disconnect_duplicate(adb: &Adb, serial: &str) -> Result<Value, String> {
    let info = assert_duplicate(adb, serial)?;
    let target = info.serial.clone().unwrap_or_default();
    let r = adb.run(&vec!["disconnect".to_string(), target.clone()], RunOpts::t(15_000));
    Ok(json!({
        "mode": "disconnect-duplicate",
        "serial": target,
        "sibling": info.sibling,
        "out": format!("{}{}", r.stdout, r.stderr).trim()
    }))
}
