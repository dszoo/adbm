//! 设备列表 / 版本 / 延迟 / 重启 / 一键诊断

use crate::runner::{Adb, CmdResult, RunOpts};
use crate::{paths, toolchain};
use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub serial: String,
    pub state: String,
    pub model: String,
    pub product: String,
    pub device: String,
    pub transport_id: String,
    pub mdns: bool,
    pub wireless: bool,
    pub host: String,
    pub port: String,
    pub addr: String,
}

#[derive(Serialize)]
pub struct DeviceList {
    pub ok: bool,
    pub devices: Vec<Device>,
    pub raw: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdnsService {
    pub name: String,
    pub kind: String,
    pub host: String,
    pub port: String,
    pub pairing: bool,
    pub connect: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbInfo {
    pub path: String,
    pub source: String,
    pub source_text: String,
    pub exists: bool,
    pub candidates: Vec<toolchain::Candidate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    pub ok: bool,
    pub client_version: String,
    pub build_version: String,
    pub path: String,
    pub source: String,
    pub source_text: String,
    pub raw: String,
}

#[derive(Serialize)]
pub struct Check {
    pub name: String,
    pub state: String,
    pub detail: String,
    pub hint: String,
}

#[derive(Serialize)]
pub struct Diag {
    pub checks: Vec<Check>,
    pub at: i64,
}

// ---------------------------------------------------------------- 解析

fn parse_device_line(line: &str) -> Option<Device> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 2 {
        return None;
    }
    let serial = parts[0].to_string();
    let state = parts[1].to_string();
    let mut model = String::new();
    let mut product = String::new();
    let mut device = String::new();
    let mut transport_id = String::new();
    for it in parts.iter().skip(2) {
        if let Some((k, v)) = it.split_once(':') {
            match k {
                "model" => model = v.replace('_', " "),
                "product" => product = v.to_string(),
                "device" => device = v.to_string(),
                "transport_id" => transport_id = v.to_string(),
                _ => {}
            }
        }
    }
    let lower = serial.to_lowercase();
    let mdns = lower.ends_with("_adb-tls-connect._tcp");
    let has_port = is_ip_port(&serial);
    let (host, port) = if has_port {
        let (h, p) = serial.rsplit_once(':').unwrap_or(("", ""));
        (h.to_string(), p.to_string())
    } else {
        (String::new(), String::new())
    };
    Some(Device {
        wireless: has_port || mdns,
        addr: if has_port { serial.clone() } else { String::new() },
        serial,
        state,
        model,
        product,
        device,
        transport_id,
        mdns,
        host,
        port,
    })
}

fn is_ip_port(s: &str) -> bool {
    let Some((h, p)) = s.rsplit_once(':') else { return false };
    let octets: Vec<&str> = h.split('.').collect();
    octets.len() == 4 && octets.iter().all(|o| !o.is_empty() && o.parse::<u8>().is_ok())
        && !p.is_empty()
        && p.parse::<u16>().is_ok()
}

pub fn parse_mdns(text: &str) -> Vec<MdnsService> {
    let mut list = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || t.to_lowercase().starts_with("list of discovered") {
            continue;
        }
        let cols: Vec<&str> = t.split('\t').filter(|s| !s.trim().is_empty()).collect();
        if cols.len() < 3 {
            continue;
        }
        let addr = cols[2].trim();
        let Some(i) = addr.rfind(':') else { continue };
        let kind = cols[1].trim().to_string();
        list.push(MdnsService {
            name: cols[0].trim().to_string(),
            pairing: kind.to_lowercase().contains("pairing"),
            connect: kind.to_lowercase().contains("connect"),
            host: addr[..i].to_string(),
            port: addr[i + 1..].to_string(),
            kind,
        });
    }
    list
}

// ---------------------------------------------------------------- 列表

pub fn list_devices(adb: &Adb) -> DeviceList {
    let r = adb.devices_raw();
    let raw = format!("{}\n{}", r.stdout, r.stderr);
    let mut devices: Vec<Device> = Vec::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('*') {
            continue;
        }
        let low = t.to_lowercase();
        if low.starts_with("list of devices") || low.starts_with("adb server") || low.starts_with("daemon")
            || low.starts_with("error:") || low.starts_with("failed")
        {
            continue;
        }
        if let Some(d) = parse_device_line(t) {
            if !d.state.is_empty() {
                devices.push(d);
            }
        }
    }

    // mDNS 序列号补真实 IP:端口，界面显示更友好
    if devices.iter().any(|d| d.mdns && d.addr.is_empty()) {
        let m = adb.mdns_raw();
        let svcs = parse_mdns(&format!("{}{}", m.stdout, m.stderr));
        for d in devices.iter_mut().filter(|d| d.mdns && d.addr.is_empty()) {
            let key = d
                .serial
                .trim_end_matches("_adb-tls-connect._tcp")
                .trim_end_matches('.')
                .to_string();
            if let Some(s) = svcs.iter().find(|s| s.name == key || s.name == d.serial) {
                d.host = s.host.clone();
                d.port = s.port.clone();
                d.addr = format!("{}:{}", s.host, s.port);
            }
        }
    }

    DeviceList { ok: r.ok, devices, raw }
}

// ---------------------------------------------------------------- 版本 / 信息

pub fn version(adb: &Adb) -> VersionInfo {
    let r = adb.version();
    let raw = format!("{}{}", r.stdout, r.stderr);
    let client = raw
        .lines()
        .find_map(|l| l.split("Android Debug Bridge version").nth(1))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let build = raw
        .lines()
        .find_map(|l| l.trim().strip_prefix("Version ").map(|s| s.trim().to_string()))
        .unwrap_or_default();
    VersionInfo {
        ok: r.ok,
        client_version: client,
        build_version: build,
        path: adb.path().map(|p| p.display().to_string()).unwrap_or_default(),
        source: adb.source(),
        source_text: toolchain::source_text(&adb.source()).to_string(),
        raw: raw.trim().to_string(),
    }
}

pub fn info(adb: &Adb, manual: &str, bundled_dir: &std::path::Path) -> AdbInfo {
    let (_, _, cands) = toolchain::resolve_pick(manual, bundled_dir);
    let p = adb.path().map(|x| x.display().to_string()).unwrap_or_default();
    AdbInfo {
        exists: !p.is_empty() && PathBuf::from(&p).exists(),
        path: p,
        source: adb.source(),
        source_text: toolchain::source_text(&adb.source()).to_string(),
        candidates: cands,
    }
}

// ---------------------------------------------------------------- 延迟

#[derive(Serialize)]
pub struct Latency {
    pub ok: bool,
    pub ms: u64,
    pub error: String,
}

/// 三次取最好：无线链路抖动大，偶发排队不该被判成「很慢」
pub fn latency(adb: &Adb, serial: &str) -> Latency {
    let mut best: Option<u64> = None;
    let mut last_err = String::new();
    for _ in 0..3 {
        let t0 = std::time::Instant::now();
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "shell".into(),
            "echo ok".into(),
        ];
        let r = adb.run(&args, RunOpts::t(8000).quiet().kind("latency"));
        let ms = t0.elapsed().as_millis() as u64;
        if r.ok && r.stdout.contains("ok") {
            best = Some(best.map_or(ms, |b: u64| b.min(ms)));
        } else {
            last_err = r.stderr.trim().to_string();
        }
        if let Some(b) = best {
            if b < 120 {
                break;
            }
        }
    }
    match best {
        Some(ms) => Latency { ok: true, ms, error: String::new() },
        None => Latency {
            ok: false,
            ms: 0,
            error: if last_err.is_empty() { "无响应".into() } else { last_err },
        },
    }
}

pub fn reboot(adb: &Adb, serial: &str, mode: &str) -> CmdResult {
    let mut args: Vec<String> = vec!["-s".into(), serial.into(), "reboot".into()];
    match mode {
        "recovery" => args.push("recovery".into()),
        "bootloader" => args.push("bootloader".into()),
        "sideload" => args.push("sideload".into()),
        _ => {}
    }
    adb.run(&args, RunOpts::t(20_000))
}

// ---------------------------------------------------------------- 诊断

fn netstat_5037() -> Option<String> {
    let mut cmd = Command::new("netstat");
    cmd.arg("-ano");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    text.lines()
        .find(|l| l.contains(":5037") && l.to_uppercase().contains("LISTENING"))
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub fn diagnose(adb: &Adb, manual: &str, bundled_dir: &std::path::Path) -> Diag {
    let mut checks: Vec<Check> = Vec::new();
    let mut push = |name: &str, state: &str, detail: String, hint: &str| {
        checks.push(Check {
            name: name.into(),
            state: state.into(),
            detail,
            hint: hint.into(),
        })
    };

    let adb_info = info(adb, manual, bundled_dir);
    if adb_info.path.is_empty() {
        push("adb 可执行文件", "bad", "没找到 adb.exe".into(), "在侧栏「adb」里指定 platform-tools\\adb.exe");
    } else if !adb_info.exists {
        push("adb 可执行文件", "bad", adb_info.path.clone(), "路径不存在，请重新指定");
    } else {
        push("adb 可执行文件", "good", adb_info.path.clone(), "");
        let others: Vec<String> = adb_info
            .candidates
            .iter()
            .filter(|c| c.exists && !c.path.eq_ignore_ascii_case(&adb_info.path))
            .map(|c| format!("{}：{}", c.source_text, c.path))
            .collect();
        push(
            "adb 来源",
            "good",
            format!("{}：{}", adb_info.source_text, adb_info.path),
            if adb_info.source == "manual" { "手动指定优先于系统 adb" } else { "" },
        );
        if !others.is_empty() {
            push(
                "其它 adb",
                "warn",
                others.join("\n"),
                "同一时间只该有一个 adb 在跟 5037 打交道，版本不同会互相杀 server",
            );
        }
    }

    let v = version(adb);
    let vtext = if v.client_version.is_empty() {
        String::new()
    } else if v.build_version.is_empty() {
        v.client_version.clone()
    } else {
        format!("{} / {}", v.client_version, v.build_version)
    };
    push(
        "adb 版本",
        if vtext.is_empty() { "bad" } else { "good" },
        if vtext.is_empty() {
            v.raw.lines().next().unwrap_or("读不到版本").to_string()
        } else {
            vtext
        },
        if v.client_version.is_empty() { "尝试「重启服务」，或重新指定 adb 路径" } else { "" },
    );

    let srv = adb.start_server();
    push(
        "adb 服务（5037）",
        if srv.ok { "good" } else { "bad" },
        if srv.ok { "服务正常".into() } else { srv.stderr.trim().to_string() },
        if srv.ok { "" } else { "可能是 5037 端口被别的 adb 版本占用" },
    );

    match netstat_5037() {
        Some(line) => push("5037 端口", "good", line, ""),
        None => push("5037 端口", "warn", "没有进程在监听 5037".into(), "adb 服务没起来，点「重启服务」"),
    }

    let dl = list_devices(adb);
    let online: Vec<&Device> = dl.devices.iter().filter(|d| d.state == "device").collect();
    let unauth: Vec<&Device> = dl.devices.iter().filter(|d| d.state == "unauthorized").collect();
    let detail = if !online.is_empty() {
        format!(
            "在线 {} 台：{}",
            online.len(),
            online
                .iter()
                .map(|d| if d.model.is_empty() { d.serial.clone() } else { d.model.clone() })
                .collect::<Vec<_>>()
                .join("、")
        )
    } else if !unauth.is_empty() {
        "设备未授权".into()
    } else {
        "没有在线设备".into()
    };
    push(
        "设备连接",
        "warn",
        detail,
        if !unauth.is_empty() {
            "在手机上点「允许 USB 调试」"
        } else if online.is_empty() {
            "插 USB 或先做无线配对"
        } else {
            ""
        },
    );

    if let Some(d) = online.first() {
        let rt = latency(adb, &d.serial);
        let state = if !rt.ok {
            "bad"
        } else if rt.ms < 120 {
            "good"
        } else if rt.ms < 450 {
            "warn"
        } else {
            "bad"
        };
        push(
            "指令往返延迟",
            state,
            if rt.ok {
                format!("{} ms（{}）", rt.ms, if d.wireless { "无线" } else { "USB" })
            } else {
                rt.error.clone()
            },
            if rt.ok { "" } else { "连接不稳，重开手机「无线调试」后重连" },
        );

        // push 通道
        let _ = paths::ensure_dir(&paths::temp_dir());
        let tmp = paths::temp_dir().join("adbtool-diag.txt");
        let _ = std::fs::write(&tmp, b"diag");
        let t0 = std::time::Instant::now();
        let args: Vec<String> = vec![
            "-s".into(),
            d.serial.clone(),
            "push".into(),
            tmp.display().to_string(),
            "/data/local/tmp/adbtool-diag.txt".into(),
        ];
        let r = adb.run(&args, RunOpts::t(20_000).quiet());
        let _ = std::fs::remove_file(&tmp);
        push(
            "文件传输通道",
            if r.ok { "good" } else { "warn" },
            if r.ok {
                format!("push 正常（{} ms）", t0.elapsed().as_millis())
            } else {
                crate::adb::wireless::classify_conn_error(&r.stderr)
            },
            if r.ok { "" } else { "可能是存储权限或空间不足" },
        );
        let _ = adb.shell(&d.serial, "rm -f /data/local/tmp/adbtool-diag.txt", RunOpts::t(8_000).quiet());
    }

    Diag { checks, at: chrono::Local::now().timestamp_millis() }
}
