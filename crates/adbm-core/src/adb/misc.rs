//! 杂项：任意 shell / 端口转发 / 存储占用 / 电池详情 / 系统开关 / 息屏时长 / UI 层级

use crate::paths::sh_quote;
use crate::runner::{Adb, RunOpts};
use regex::Regex;
use serde::Serialize;

#[derive(Serialize)]
pub struct ExecOut {
    pub ok: bool,
    pub out: String,
    pub code: i32,
}

pub fn exec_shell(adb: &Adb, serial: &str, cmd: &str) -> ExecOut {
    let r = adb.shell(serial, cmd, RunOpts::t(60_000));
    ExecOut { ok: r.ok, out: format!("{}{}", r.stdout, r.stderr), code: r.code }
}

// ---------------------------------------------------------------- 端口转发

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PortRule {
    pub serial: String,
    pub local: String,
    pub remote: String,
}

pub fn parse_port_rules(text: &str) -> Vec<PortRule> {
    text.lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 3 {
                return None;
            }
            Some(PortRule {
                serial: parts[0].to_string(),
                local: parts[1].to_string(),
                remote: parts[2..].join(" "),
            })
        })
        .collect()
}

#[derive(Serialize)]
pub struct PortList {
    pub ok: bool,
    pub rules: Vec<PortRule>,
    pub error: String,
}

pub fn port_list(adb: &Adb, serial: &str, kind: &str) -> PortList {
    let dir = if kind == "reverse" { "reverse" } else { "forward" };
    let args: Vec<String> = vec!["-s".into(), serial.into(), dir.into(), "--list".into()];
    let r = adb.run(&args, RunOpts::t(15_000));
    PortList { ok: r.ok, rules: parse_port_rules(&r.stdout), error: r.stderr.trim().to_string() }
}

#[derive(Serialize)]
pub struct PortChange {
    pub ok: bool,
    pub out: String,
    pub code: i32,
}

pub fn port_change(
    adb: &Adb,
    serial: &str,
    kind: &str,
    action: &str,
    local: &str,
    remote: &str,
) -> Result<PortChange, String> {
    let dir = if kind == "reverse" { "reverse" } else { "forward" };
    let mut args: Vec<String> = vec!["-s".into(), serial.into(), dir.into()];
    match action {
        "add" => {
            if local.is_empty() || remote.is_empty() {
                return Err("本机地址与远端地址都不能为空".into());
            }
            args.push(local.into());
            args.push(remote.into());
        }
        "remove" => {
            if local.is_empty() {
                return Err("本机地址不能为空".into());
            }
            args.push("--remove".into());
            args.push(local.into());
        }
        "removeAll" => args.push("--remove-all".into()),
        other => return Err(format!("未知的端口转发操作：{}", other)),
    }
    let r = adb.run(&args, RunOpts::t(15_000));
    Ok(PortChange { ok: r.ok, out: format!("{}{}", r.stdout, r.stderr), code: r.code })
}

// ---------------------------------------------------------------- 存储占用

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageRow {
    pub mb: u64,
    pub path: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageTotal {
    pub size_mb: u64,
    pub used_mb: u64,
    pub free_mb: u64,
    pub pct: u64,
}

#[derive(Serialize)]
pub struct StorageTop {
    pub dir: String,
    pub rows: Vec<StorageRow>,
    pub total: Option<StorageTotal>,
    pub raw: String,
}

pub fn storage_top(adb: &Adb, serial: &str, dir: &str, limit: u32) -> StorageTop {
    let d = if dir.is_empty() { "/sdcard" } else { dir };
    let n = limit.clamp(1, 50);
    let du_cmd = format!("du -sm {}/* 2>/dev/null | sort -rn | head -{}", sh_quote(d), n);
    let df_cmd = format!("df -m {} 2>/dev/null", sh_quote(d));
    let du_r = adb.shell(serial, &du_cmd, RunOpts::t(120_000));
    let df_r = adb.shell(serial, &df_cmd, RunOpts::t(15_000));

    let rows = du_r
        .stdout
        .lines()
        .filter_map(|l| {
            let t = l.trim();
            if t.is_empty() {
                return None;
            }
            let (mb, p) = t.split_once(char::is_whitespace)?;
            let mb = mb.parse::<u64>().ok()?;
            let path = p.trim().to_string();
            let name = path.rsplit('/').find(|s| !s.is_empty()).unwrap_or(&path).to_string();
            Some(StorageRow { mb, path, name })
        })
        .collect();

    let raw = df_r
        .stdout
        .lines()
        .filter(|l| l.contains('/') || l.contains('%'))
        .last()
        .unwrap_or("")
        .trim()
        .to_string();
    let total = Regex::new(r"(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%").unwrap().captures(&raw).map(|c| {
        StorageTotal {
            size_mb: c[2].parse().unwrap_or(0),
            used_mb: c[3].parse().unwrap_or(0),
            free_mb: c[4].parse().unwrap_or(0),
            pct: c[5].parse().unwrap_or(0),
        }
    });

    StorageTop { dir: d.to_string(), rows, total, raw }
}

// ---------------------------------------------------------------- 电池

fn batt_health(v: &str) -> String {
    match v {
        "1" => "未知".into(),
        "2" => "良好".into(),
        "3" => "过热".into(),
        "4" => "已损坏".into(),
        "5" => "过压".into(),
        "6" => "未指定故障".into(),
        "7" => "过冷".into(),
        other => other.to_string(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Battery {
    pub level: i64,
    pub scale: i64,
    pub status: i64,
    pub health: String,
    pub present: bool,
    pub voltage_mv: i64,
    pub temperature_c: f64,
    pub technology: String,
    pub charge_counter_uah: i64,
    pub current_now_ma: i64,
    pub cycle_count: i64,
    pub raw: String,
}

pub fn battery_detail(adb: &Adb, serial: &str) -> Battery {
    let b = adb.shell(serial, "dumpsys battery", RunOpts::t(15_000));
    let cyc = adb.shell(serial, "cat /sys/class/power_supply/battery/cycle_count 2>/dev/null", RunOpts::t(8_000));
    let chg = adb.shell(
        serial,
        "cat /sys/class/power_supply/battery/current_now 2>/dev/null; cat /sys/class/power_supply/battery/voltage_now 2>/dev/null",
        RunOpts::t(8_000),
    );
    let text = b.stdout.clone();
    let get = |k: &str| -> String {
        Regex::new(&format!(r"(?m)^\s*{}:\s*(.+)$", regex::escape(k)))
            .ok()
            .and_then(|re| re.captures(&text))
            .map(|c| c[1].trim().to_string())
            .unwrap_or_default()
    };
    let chg_lines: Vec<&str> = chg.stdout.lines().collect();
    let current_now = chg_lines.first().map(|s| s.trim().parse::<i64>().unwrap_or(0)).unwrap_or(0);
    let voltage_now = chg_lines.get(1).map(|s| s.trim().parse::<i64>().unwrap_or(0)).unwrap_or(0);
    let voltage_mv = get("voltage").parse::<i64>().unwrap_or(0);
    Battery {
        level: get("level").parse::<i64>().unwrap_or(0),
        scale: {
            let s = get("scale").parse::<i64>().unwrap_or(0);
            if s == 0 { 100 } else { s }
        },
        status: get("status").parse::<i64>().unwrap_or(0),
        health: batt_health(&get("health")),
        present: get("present") == "true",
        voltage_mv: if voltage_mv != 0 { voltage_mv } else { (voltage_now as f64 / 1000.0).round() as i64 },
        temperature_c: get("temperature").parse::<f64>().unwrap_or(0.0) / 10.0,
        technology: get("technology"),
        charge_counter_uah: get("Charge counter").parse::<i64>().unwrap_or(0),
        current_now_ma: if current_now != 0 { (current_now as f64 / 1000.0).round() as i64 } else { 0 },
        cycle_count: cyc.stdout.trim().parse::<i64>().unwrap_or(0),
        raw: text.trim().to_string(),
    }
}

// ---------------------------------------------------------------- 系统开关

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToggleState {
    pub label: String,
    pub on: bool,
    pub raw: String,
}

pub fn toggle_keys() -> [&'static str; 6] {
    ["wifi", "bt", "data", "airplane", "stayon", "anim"]
}

fn toggle_get_cmd(key: &str) -> Option<&'static str> {
    Some(match key {
        "wifi" => "settings get global wifi_on",
        "bt" => "settings get global bluetooth_on",
        "data" => "settings get global mobile_data",
        "airplane" => "settings get global airplane_mode_on",
        "stayon" => "settings get global stay_on_while_plugged_in",
        "anim" => "settings get global window_animation_scale",
        _ => return None,
    })
}

fn toggle_label(key: &str) -> &'static str {
    match key {
        "wifi" => "Wi-Fi",
        "bt" => "蓝牙",
        "data" => "移动数据",
        "airplane" => "飞行模式",
        "stayon" => "屏幕常亮",
        "anim" => "动画缩放",
        _ => "",
    }
}

fn toggle_set_cmd(key: &str, on: bool) -> Option<String> {
    let s = match key {
        "wifi" => format!("svc wifi {}", if on { "enable" } else { "disable" }),
        "bt" => format!("svc bluetooth {}", if on { "enable" } else { "disable" }),
        "data" => format!("svc data {}", if on { "enable" } else { "disable" }),
        "airplane" => format!(
            "settings put global airplane_mode_on {}; am broadcast -a android.intent.action.AIRPLANE_MODE --ez state {}",
            if on { 1 } else { 0 },
            if on { "true" } else { "false" }
        ),
        "stayon" => format!("svc power stayon {}", if on { "true" } else { "false" }),
        "anim" => {
            let v = if on { 1 } else { 0 };
            format!(
                "settings put global window_animation_scale {}; settings put global transition_animation_scale {}; settings put global animator_duration_scale {}",
                v, v, v
            )
        }
        _ => return None,
    };
    Some(s)
}

pub fn toggles_get(adb: &Adb, serial: &str) -> Vec<(String, ToggleState)> {
    let keys = toggle_keys();
    let script = keys
        .iter()
        .filter_map(|k| toggle_get_cmd(k).map(|c| format!("{} 2>/dev/null", c)))
        .collect::<Vec<_>>()
        .join("; echo @@; ");
    let r = adb.shell(serial, &script, RunOpts::t(20_000));
    let parts: Vec<&str> = r.stdout.split("@@").collect();
    keys.iter()
        .enumerate()
        .map(|(i, k)| {
            let v = parts
                .get(i)
                .map(|s| s.lines().last().unwrap_or("").trim().to_string())
                .unwrap_or_default();
            let on = v == "1"
                || v == "true"
                || (*k == "anim" && v.parse::<f64>().map(|n| n > 0.0).unwrap_or(false));
            (
                k.to_string(),
                ToggleState { label: toggle_label(k).to_string(), on, raw: v },
            )
        })
        .collect()
}

#[derive(Serialize)]
pub struct ToggleSet {
    pub ok: bool,
    pub out: String,
}

pub fn toggle_set(adb: &Adb, serial: &str, key: &str, on: bool) -> Result<ToggleSet, String> {
    let cmd = toggle_set_cmd(key, on).ok_or_else(|| format!("未知开关：{}", key))?;
    let r = adb.shell(serial, &cmd, RunOpts::t(15_000));
    Ok(ToggleSet { ok: r.ok, out: format!("{}{}", r.stdout, r.stderr).trim().to_string() })
}

#[derive(Serialize)]
pub struct OffTimeout {
    pub ms: i64,
}

pub fn screen_off_timeout(adb: &Adb, serial: &str, ms: Option<i64>) -> OffTimeout {
    match ms {
        None => {
            let r = adb.shell(serial, "settings get system screen_off_timeout", RunOpts::t(8_000));
            OffTimeout { ms: r.stdout.trim().parse::<i64>().unwrap_or(0) }
        }
        Some(v) => {
            let v = v.clamp(15_000, 1_800_000);
            let _ = adb.shell(serial, &format!("settings put system screen_off_timeout {}", v), RunOpts::t(8_000));
            OffTimeout { ms: v }
        }
    }
}

// ---------------------------------------------------------------- UI 层级

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UiNode {
    pub depth: usize,
    pub cls: String,
    pub text: String,
    pub desc: String,
    pub id: String,
    pub pkg: String,
    pub clickable: bool,
    pub scrollable: bool,
    pub enabled: bool,
    pub checked: bool,
    pub bounds: String,
    pub x: i64,
    pub y: i64,
}

pub fn parse_ui_xml(xml: &str) -> Vec<UiNode> {
    let node_re = Regex::new(r"<node\b[^>]*/>|</node>").unwrap();
    let attr_re = Regex::new(r#"([\w-]+)="([^"]*)""#).unwrap();
    let bounds_re = Regex::new(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]").unwrap();
    let mut nodes = Vec::new();
    let mut depth: usize = 0;
    for tk in node_re.find_iter(xml).map(|m| m.as_str()) {
        if tk == "</node>" {
            depth = depth.saturating_sub(1);
            continue;
        }
        let mut attrs: Vec<(String, String)> = Vec::new();
        for c in attr_re.captures_iter(tk) {
            attrs.push((c[1].to_string(), c[2].to_string()));
        }
        let get = |k: &str| {
            attrs
                .iter()
                .find(|(a, _)| a == k)
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        let bounds = get("bounds");
        let (x, y) = bounds_re
            .captures(&bounds)
            .map(|c| {
                let n = |i: usize| c[i].parse::<i64>().unwrap_or(0);
                ((n(1) + n(3)) / 2, (n(2) + n(4)) / 2)
            })
            .unwrap_or((0, 0));
        let cls = get("class");
        nodes.push(UiNode {
            depth,
            cls: cls.rsplit('.').next().unwrap_or("").to_string(),
            text: get("text"),
            desc: get("content-desc"),
            id: get("resource-id"),
            pkg: get("package"),
            clickable: get("clickable") == "true",
            scrollable: get("scrollable") == "true",
            enabled: get("enabled") != "false",
            checked: get("checked") == "true",
            bounds,
            x,
            y,
        });
        if !tk.ends_with("/>") {
            depth += 1;
        }
    }
    nodes
}

#[derive(Serialize)]
pub struct UiDump {
    pub xml: String,
    pub nodes: Vec<UiNode>,
    pub total: usize,
}
pub fn ui_dump(adb: &Adb, serial: &str) -> Result<UiDump, String> {
    let remote = "/sdcard/adbtool-ui.xml";
    let mut xml = String::new();
    // uiautomator 偶发空转（界面在动画 / 刚启动），重试三次
    for i in 0..3 {
        let _ = adb.shell(serial, &format!("uiautomator dump --compressed {} 2>&1", remote), RunOpts::t(30_000));
        // 有的 ROM（vivo / 部分 Android 14）不认指定路径，固定往 /sdcard/window_dump.xml 写，两个都收一遍再删
        let r = adb.shell(
            serial,
            &format!(
                "cat {} 2>/dev/null; rm -f {}; if [ -s /sdcard/window_dump.xml ]; then cat /sdcard/window_dump.xml; rm -f /sdcard/window_dump.xml; fi",
                remote, remote
            ),
            RunOpts::t(20_000),
        );
        xml = r.stdout.trim().to_string();
        if xml.starts_with("<?xml") || xml.starts_with("<hierarchy") {
            break;
        }
        if i < 2 {
            std::thread::sleep(std::time::Duration::from_millis(800));
        }
    }
    if !xml.starts_with("<?xml") && !xml.starts_with("<hierarchy") {
        let head: String = xml.chars().take(200).collect();
        return Err(format!(
            "抓取 UI 层级失败：{}",
            if head.is_empty() { "设备没有返回内容".to_string() } else { head }
        ));
    }
    let nodes = parse_ui_xml(&xml);
    let total = nodes.len();
    Ok(UiDump {
        xml: xml.chars().take(400_000).collect(),
        nodes: nodes.into_iter().take(800).collect(),
        total,
    })
}

/// 清掉本工具在设备上留下的临时文件：截图、录屏、UI dump、诊断小文件。
/// 正常流程每步都会自己删，这条是兜底——上次异常退出、录屏中途关程序之类留下的东西。
pub fn sweep_residue(adb: &Adb, serial: &str) -> String {
    const CMD: &str = concat!(
        "rm -f /sdcard/adbtool-*.mp4 /sdcard/adbtool-shot.png /sdcard/adbtool-ui.xml ",
        "/sdcard/window_dump.xml /sdcard/adbtool-*.xml /data/local/tmp/adbtool-* 2>/dev/null; ",
        "if ls /sdcard/adbtool-* /sdcard/window_dump.xml >/dev/null 2>&1; then echo left; else echo clean; fi"
    );
    let r = adb.shell(serial, CMD, RunOpts::t(15_000).quiet());
    let out = r.stdout.trim().to_string();
    if out.contains("clean") {
        "clean".to_string()
    } else {
        out
    }
}
