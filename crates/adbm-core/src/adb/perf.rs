//! 性能与稳定性：实时采样 / 进程 Top / 崩溃 ANR / 单应用帧率与 CPU / 冷启动

use crate::runner::{Adb, RunOpts};
use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub ts: i64,
    pub cores: u32,
    pub cpu_pct: Option<f64>,
    pub cpu_max: f64,
    pub mem_total: u64,
    pub mem_used: u64,
    pub mem_avail: u64,
    pub mem_pct: f64,
    pub level: Option<i64>,
    pub status: String,
    pub batt_temp: Option<f64>,
    pub soc_temp: Option<f64>,
    pub voltage: Option<i64>,
    pub rx_total: u64,
    pub tx_total: u64,
    pub rx_bps: Option<f64>,
    pub tx_bps: Option<f64>,
}

struct Prev {
    total: u64,
    idle: u64,
    rx: u64,
    tx: u64,
    ts: i64,
}

static PREV: Mutex<Option<HashMap<String, Prev>>> = Mutex::new(None);

pub fn sample(adb: &Adb, serial: &str) -> Result<Sample, String> {
    let script = [
        "cat /proc/stat",
        "grep -E 'MemTotal|MemAvailable' /proc/meminfo",
        "dumpsys battery",
        "cat /proc/net/dev",
        "cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null",
        "grep -c ^processor /proc/cpuinfo 2>/dev/null || nproc 2>/dev/null",
    ]
    .join("; echo \"@@\"; ");

    let r = adb.shell(serial, &script, RunOpts::t(20_000));
    if !r.ok {
        return Err(if r.stderr.trim().is_empty() { "采样失败".into() } else { r.stderr.trim().to_string() });
    }
    let parts: Vec<&str> = r.stdout.split("@@").collect();
    let get = |i: usize| -> String { parts.get(i).map(|s| s.to_string()).unwrap_or_default() };
    let ts = chrono::Local::now().timestamp_millis();

    let cores = get(5).trim().parse::<u32>().unwrap_or(0).max(1);

    let cpu_line = get(0)
        .lines()
        .find(|l| l.starts_with("cpu "))
        .unwrap_or("")
        .to_string();
    let nums: Vec<u64> = cpu_line
        .split_whitespace()
        .skip(1)
        .take(8)
        .map(|x| x.parse::<u64>().unwrap_or(0))
        .collect();
    let total: u64 = nums.iter().sum();
    let idle = nums.get(3).copied().unwrap_or(0) + nums.get(4).copied().unwrap_or(0);

    let mem_re = Regex::new(r"^(\w+):\s+(\d+)").unwrap();
    let mut mem: HashMap<String, u64> = HashMap::new();
    for line in get(1).lines() {
        if let Some(c) = mem_re.captures(line) {
            mem.insert(c[1].to_string(), c[2].parse::<u64>().unwrap_or(0) * 1024);
        }
    }
    let mem_total = *mem.get("MemTotal").unwrap_or(&0);
    let mem_avail = *mem.get("MemAvailable").unwrap_or(&0);
    let mem_used = mem_total.saturating_sub(mem_avail);

    let mut batt: HashMap<String, String> = HashMap::new();
    for line in get(2).lines() {
        if let Some((k, v)) = line.split_once(':') {
            batt.insert(k.trim().to_string(), v.trim().to_string());
        }
    }

    let net_re = Regex::new(
        r"^\s*(\w+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)",
    )
    .unwrap();
    let mut rx: u64 = 0;
    let mut tx: u64 = 0;
    for line in get(3).lines() {
        if let Some(c) = net_re.captures(line) {
            if &c[1] == "lo" {
                continue;
            }
            rx += c[2].parse::<u64>().unwrap_or(0);
            tx += c[3].parse::<u64>().unwrap_or(0);
        }
    }

    let mut soc_temp: f64 = 0.0;
    for raw in get(4).lines() {
        let v = raw.trim().parse::<f64>().unwrap_or(0.0);
        if v < 1000.0 || v > 150_000.0 {
            continue;
        }
        let c = v / 1000.0;
        if c > soc_temp {
            soc_temp = c;
        }
    }

    let mut guard = PREV.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    let prev = map.get(serial).map(|p| (p.total, p.idle, p.rx, p.tx, p.ts));
    map.insert(serial.to_string(), Prev { total, idle, rx, tx, ts });
    drop(guard);

    let mut cpu_pct: Option<f64> = None;
    let mut rx_bps: Option<f64> = None;
    let mut tx_bps: Option<f64> = None;
    if let Some((pt, pi, prx, ptx, pts)) = prev {
        let dt = (ts - pts) as f64 / 1000.0;
        let d_total = total.saturating_sub(pt);
        let d_idle = idle.saturating_sub(pi);
        if d_total > 0 {
            cpu_pct = Some(
                (((d_total.saturating_sub(d_idle)) as f64 / d_total as f64) * 100.0 * cores as f64)
                    .clamp(0.0, cores as f64 * 100.0),
            );
        }
        if dt > 0.2 {
            rx_bps = Some((rx.saturating_sub(prx) as f64 / dt).max(0.0));
            tx_bps = Some((tx.saturating_sub(ptx) as f64 / dt).max(0.0));
        }
    }

    Ok(Sample {
        ts,
        cores,
        cpu_pct: cpu_pct.map(|v| (v * 10.0).round() / 10.0),
        cpu_max: cores as f64 * 100.0,
        mem_total,
        mem_used,
        mem_avail,
        mem_pct: if mem_total > 0 {
            ((mem_used as f64 / mem_total as f64) * 1000.0).round() / 10.0
        } else {
            0.0
        },
        level: batt.get("level").and_then(|v| v.parse::<i64>().ok()),
        status: batt.get("status").cloned().unwrap_or_default(),
        batt_temp: batt.get("temperature").and_then(|v| v.parse::<f64>().ok()).map(|v| v / 10.0),
        soc_temp: if soc_temp > 0.0 { Some((soc_temp * 10.0).round() / 10.0) } else { None },
        voltage: batt.get("voltage").and_then(|v| v.parse::<i64>().ok()),
        rx_total: rx,
        tx_total: tx,
        rx_bps,
        tx_bps,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcRow {
    pub pid: i64,
    pub user: String,
    pub state: String,
    pub cpu: f64,
    pub mem_pct: f64,
    pub res: String,
    pub time: String,
    pub name: String,
    pub pkg: String,
}

#[derive(Serialize)]
pub struct Procs {
    pub rows: Vec<ProcRow>,
    pub head: Vec<String>,
}

pub fn procs(adb: &Adb, serial: &str, limit: u32) -> Procs {
    let m = limit.clamp(5, 40);
    let r = adb.shell(serial, &format!("top -b -n 1 -m {}", m), RunOpts::t(20_000));
    let re = Regex::new(
        r"^\s*(\d+)\s+(\S+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([A-Z])\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.+)$",
    )
    .unwrap();
    let pkg_re = Regex::new(r"^([a-z][\w.]*[a-z0-9])(?::[\w.]+)?$").unwrap();
    let mut rows = Vec::new();
    let mut head = Vec::new();
    for line in r.stdout.lines() {
        if line.starts_with("Tasks:") || line.starts_with("  Mem:") || line.starts_with("Swap:") {
            head.push(line.trim().to_string());
        }
        let Some(c) = re.captures(line) else { continue };
        let name = c[12].trim().to_string();
        if name.starts_with("top") {
            continue;
        }
        let pkg = pkg_re
            .captures(&name)
            .map(|m| m[1].to_string())
            .filter(|s| s.contains('.'))
            .unwrap_or_default();
        rows.push(ProcRow {
            pid: c[1].parse().unwrap_or(0),
            user: c[2].to_string(),
            state: c[8].to_string(),
            cpu: c[9].parse().unwrap_or(0.0),
            mem_pct: c[10].parse().unwrap_or(0.0),
            res: c[6].to_string(),
            time: c[11].to_string(),
            name,
            pkg,
        });
    }
    Procs { rows, head }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashRow {
    pub time: String,
    pub kind: String,
    pub pkg: String,
    pub message: String,
}

pub fn crash_list(adb: &Adb, serial: &str, limit: usize) -> Vec<CrashRow> {
    let crash_r = adb.shell(serial, "logcat -b crash -d -t 400", RunOpts::t(20_000));
    let anr_r = adb.shell(
        serial,
        "logcat -d -t 600 -s ActivityManager:* | grep -E 'ANR in|Force stopping' ",
        RunOpts::t(20_000),
    );
    let ts_re = Regex::new(r"^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})").unwrap();
    let proc_re = Regex::new(r"Process:\s*([\w.:]+)").unwrap();
    let err_re = Regex::new(r"^\s*(?:E|F)/[\w.$]+\s*\(\s*\d+\):\s*(.+)$").unwrap();

    let mut out: Vec<CrashRow> = Vec::new();
    let mut cur: Option<usize> = None;
    for line in crash_r.stdout.lines() {
        if line.contains("FATAL EXCEPTION") {
            let time = ts_re.captures(line).map(|c| c[1].to_string()).unwrap_or_default();
            out.push(CrashRow { time, kind: "crash".into(), pkg: String::new(), message: String::new() });
            cur = Some(out.len() - 1);
            continue;
        }
        let Some(i) = cur else { continue };
        if out[i].pkg.is_empty() {
            if let Some(c) = proc_re.captures(line) {
                out[i].pkg = c[1].to_string();
                continue;
            }
        }
        if out[i].message.is_empty() {
            if let Some(c) = err_re.captures(line) {
                out[i].message = c[1].trim().chars().take(160).collect();
            }
        }
    }

    let anr_re = Regex::new(r"^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}).*ANR in ([\w.]+)").unwrap();
    for line in anr_r.stdout.lines() {
        if let Some(c) = anr_re.captures(line) {
            out.push(CrashRow {
                time: c[1].to_string(),
                kind: "anr".into(),
                pkg: c[2].to_string(),
                message: "ANR（应用无响应）".into(),
            });
        }
    }
    out.sort_by(|a, b| b.time.cmp(&a.time));
    out.truncate(limit);
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnrRow {
    pub pkg: String,
    pub time: String,
    pub reason: String,
    pub text: String,
    pub stack: String,
}

pub fn anr_list(adb: &Adb, serial: &str, limit: usize) -> Vec<AnrRow> {
    let r = adb.shell(serial, "dumpsys activity anrs", RunOpts::t(30_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let mut blocks: Vec<&str> = text.split("\nANR in ").collect();
    if let Some(first) = blocks.first().copied() {
        if !first.starts_with("ANR in ") {
            blocks.remove(0);
        }
    }
    let pkg_re = Regex::new(r"ANR in (\S+)").unwrap();
    let time_re = Regex::new(r"Time:\s*(.+)").unwrap();
    let reason_re = Regex::new(r"Reason:\s*(.+)").unwrap();
    blocks
        .into_iter()
        .take(limit)
        .map(|b| {
            let first = b.lines().next().unwrap_or("");
            let pkg = pkg_re.captures(first).map(|c| c[1].to_string()).unwrap_or_else(|| {
                // split 去掉了前缀 "ANR in "，首行就是包名
                first.split_whitespace().next().unwrap_or("").to_string()
            });
            let stack = b
                .lines()
                .filter(|l| {
                    let t = l.trim_start();
                    l.starts_with("    at ") || t.starts_with("at ") || l.starts_with("\"main\"") || l.starts_with("DALVIK THREADS")
                })
                .take(14)
                .collect::<Vec<_>>()
                .join("\n");
            AnrRow {
                pkg,
                time: time_re.captures(b).map(|c| c[1].trim().to_string()).unwrap_or_default(),
                reason: reason_re.captures(b).map(|c| c[1].trim().to_string()).unwrap_or_default(),
                text: b.chars().take(20_000).collect(),
                stack,
            }
        })
        .collect()
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Gfx {
    pub frames: Option<u64>,
    pub janky: Option<u64>,
    pub janky_pct: Option<f64>,
    pub p50: Option<u64>,
    pub p90: Option<u64>,
    pub p95: Option<u64>,
    pub p99: Option<u64>,
    pub missed_vsync: Option<u64>,
    pub slow_ui: Option<u64>,
    pub slow_draw: Option<u64>,
}

pub fn gfx_reset(adb: &Adb, serial: &str, pkg: &str) -> bool {
    let _ = adb.shell(serial, &format!("dumpsys gfxinfo {} reset", pkg), RunOpts::t(20_000));
    true
}

pub fn gfxinfo(adb: &Adb, serial: &str, pkg: &str) -> Result<Gfx, String> {
    let r = adb.shell(serial, &format!("dumpsys gfxinfo {}", pkg), RunOpts::t(30_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let low = text.to_lowercase();
    if low.contains("no process found") || low.contains("unable to find process") || low.contains("unknown package") {
        return Err("这个应用没在运行，先启动它再测帧率".into());
    }
    let num = |re: &str| -> Option<u64> {
        Regex::new(re)
            .ok()
            .and_then(|r| r.captures(&text))
            .and_then(|c| c[1].parse::<u64>().ok())
    };
    let fnum = |re: &str| -> Option<f64> {
        Regex::new(re)
            .ok()
            .and_then(|r| r.captures(&text))
            .and_then(|c| c[1].parse::<f64>().ok())
    };
    Ok(Gfx {
        frames: num(r"Total frames rendered:\s*(\d+)"),
        janky: num(r"Janky frames:\s*(\d+)"),
        janky_pct: fnum(r"Janky frames:\s*\d+\s*\(([\d.]+)%\)"),
        p50: num(r"50th percentile:\s*(\d+)ms"),
        p90: num(r"90th percentile:\s*(\d+)ms"),
        p95: num(r"95th percentile:\s*(\d+)ms"),
        p99: num(r"99th percentile:\s*(\d+)ms"),
        missed_vsync: num(r"Number Missed Vsync:\s*(\d+)"),
        slow_ui: num(r"Number Slow UI thread:\s*(\d+)"),
        slow_draw: num(r"Number Slow issue draw commands:\s*(\d+)"),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppProc {
    pub pid: i64,
    pub ticks: u64,
    pub rss_kb: u64,
    pub threads: u64,
}

pub fn app_proc(adb: &Adb, serial: &str, pkg: &str) -> AppProc {
    let cmd = format!(
        "p=$(pidof {}); if [ -z \"$p\" ]; then echo NOPID; else echo \"PID $p\"; cat /proc/$p/stat 2>/dev/null | cut -d' ' -f14,15; grep -E 'VmRSS|Threads' /proc/$p/status 2>/dev/null; fi",
        pkg
    );
    let r = adb.shell(serial, &cmd, RunOpts::t(20_000));
    let text = format!("{}{}", r.stdout, r.stderr).trim().to_string();
    if text.is_empty() || text.contains("NOPID") {
        return AppProc { pid: 0, ticks: 0, rss_kb: 0, threads: 0 };
    }
    let lines: Vec<&str> = text.lines().collect();
    let pid = lines
        .first()
        .map(|l| l.replace("PID", "").trim().parse::<i64>().unwrap_or(0))
        .unwrap_or(0);
    let ticks = lines
        .get(1)
        .map(|l| l.split_whitespace().filter_map(|x| x.parse::<u64>().ok()).sum())
        .unwrap_or(0);
    let rss = Regex::new(r"VmRSS:\s*(\d+)\s*kB")
        .unwrap()
        .captures(&text)
        .and_then(|c| c[1].parse::<u64>().ok())
        .unwrap_or(0);
    let threads = Regex::new(r"Threads:\s*(\d+)")
        .unwrap()
        .captures(&text)
        .and_then(|c| c[1].parse::<u64>().ok())
        .unwrap_or(0);
    AppProc { pid, ticks, rss_kb: rss, threads }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdStart {
    pub component: String,
    pub this_time: Option<u64>,
    pub total_time: Option<u64>,
    pub wait_time: Option<u64>,
    pub status: String,
    pub error: String,
}

pub fn cold_start(adb: &Adb, serial: &str, pkg: &str) -> Result<ColdStart, String> {
    let rr = adb.shell(serial, &format!("cmd package resolve-activity --brief {}", pkg), RunOpts::t(20_000));
    let comp = format!("{}{}", rr.stdout, rr.stderr)
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .rev()
        .find(|l| l.contains('/'))
        .unwrap_or_default();
    if comp.is_empty() {
        return Err("找不到这个应用的启动 Activity".into());
    }
    let r = adb.shell(serial, &format!("am start -W -S -n {}", comp), RunOpts::t(60_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let g = |k: &str| -> Option<u64> {
        Regex::new(&format!(r"{}\:\s*(\d+)", k))
            .ok()
            .and_then(|re| re.captures(&text))
            .and_then(|c| c[1].parse::<u64>().ok())
    };
    let status = Regex::new(r"Status:\s*(\S+)")
        .unwrap()
        .captures(&text)
        .map(|c| c[1].to_string())
        .unwrap_or_default();
    let err = if text.contains("Error") || text.contains("Exception") {
        text.chars().take(240).collect::<String>()
    } else {
        String::new()
    };
    let out = ColdStart {
        component: comp,
        this_time: g("ThisTime"),
        total_time: g("TotalTime"),
        wait_time: g("WaitTime"),
        status,
        error: err.clone(),
    };
    if out.total_time.is_none() && !err.is_empty() {
        return Err(format!("启动失败：{}", err));
    }
    Ok(out)
}

pub fn kill_app(adb: &Adb, serial: &str, pkg: &str) {
    let _ = adb.shell(serial, &format!("am force-stop {}", pkg), RunOpts::t(15_000));
}
