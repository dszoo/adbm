//! 概览页设备信息：getprop + wm size/density + 电池 + 存储 + 局域网 IP

use crate::paths::human_size;
use crate::runner::{Adb, RunOpts};
use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Battery {
    pub level: Option<i64>,
    pub status: String,
    pub temperature: String,
    pub voltage: String,
    pub charging: bool,
    pub health: String,
}

#[derive(Serialize, Default)]
pub struct Storage {
    pub total: u64,
    pub used: u64,
    pub free: u64,
    pub pct: u64,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub brand: String,
    pub model: String,
    pub market_name: String,
    pub device: String,
    pub android: String,
    pub sdk: String,
    pub abi: String,
    pub soc: String,
    pub resolution: String,
    pub resolution_override: String,
    pub density: String,
    pub density_override: String,
    pub battery: Battery,
    pub storage: Option<Storage>,
    pub storage_text: String,
    pub lan_ip: String,
    pub uptime: String,
    pub fingerprint: String,
}

fn parse_props(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix('[') {
            if let Some((key, val)) = rest.split_once("]: [") {
                let val = val.trim_end_matches(']');
                out.insert(key.to_string(), val.to_string());
            }
        }
    }
    out
}

fn pick(props: &HashMap<String, String>, keys: &[&str]) -> String {
    for k in keys {
        if let Some(v) = props.get(*k) {
            if !v.trim().is_empty() {
                return v.trim().to_string();
            }
        }
    }
    String::new()
}

pub fn device_info(adb: &Adb, serial: &str) -> Result<DeviceInfo, String> {
    let props_r = adb.shell(serial, "getprop", RunOpts::t(20_000));
    let props = parse_props(&props_r.stdout);
    if !props_r.ok || props.is_empty() {
        let msg = props_r.stderr.trim();
        return Err(format!(
            "读取设备信息失败：{}",
            if msg.is_empty() { "设备无响应" } else { msg }
        ));
    }

    let size_r = adb.shell(serial, "wm size", RunOpts::t(8000));
    let density_r = adb.shell(serial, "wm density", RunOpts::t(8000));
    let batt_r = adb.shell(serial, "dumpsys battery", RunOpts::t(10_000));
    let df_r = adb.shell(serial, "df /data", RunOpts::t(10_000));
    let ip_r = adb.shell(
        serial,
        "ip -f inet addr show wlan0 2>/dev/null || ifconfig wlan0 2>/dev/null",
        RunOpts::t(8000),
    );

    let size_re = Regex::new(r"Physical size:\s*(\d+)x(\d+)").unwrap();
    let ov_re = Regex::new(r"Override size:\s*(\d+)x(\d+)").unwrap();
    let dphys_re = Regex::new(r"Physical density:\s*(\d+)").unwrap();
    let dov_re = Regex::new(r"Override density:\s*(\d+)").unwrap();

    let resolution = size_re
        .captures(&size_r.stdout)
        .map(|c| format!("{}×{}", &c[1], &c[2]))
        .unwrap_or_default();
    let resolution_override = ov_re
        .captures(&size_r.stdout)
        .map(|c| format!("{}×{}", &c[1], &c[2]))
        .unwrap_or_default();
    let density = dphys_re
        .captures(&density_r.stdout)
        .map(|c| c[1].to_string())
        .unwrap_or_default();
    let density_override = dov_re
        .captures(&density_r.stdout)
        .map(|c| c[1].to_string())
        .unwrap_or_default();

    let mut batt_map: HashMap<String, String> = HashMap::new();
    for line in batt_r.stdout.lines() {
        if let Some((k, v)) = line.split_once(':') {
            batt_map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    let battery = Battery {
        level: batt_map.get("level").and_then(|v| v.parse::<i64>().ok()),
        status: batt_map.get("status").cloned().unwrap_or_default(),
        temperature: batt_map
            .get("temperature")
            .and_then(|v| v.parse::<f64>().ok())
            .map(|v| format!("{:.1}", v / 10.0))
            .unwrap_or_default(),
        voltage: batt_map.get("voltage").cloned().unwrap_or_default(),
        charging: ["AC powered", "USB powered", "Wireless powered"]
            .iter()
            .any(|k| batt_map.get(*k).map(|v| v == "true").unwrap_or(false)),
        health: batt_map.get("health").cloned().unwrap_or_default(),
    };

    let mut storage: Option<Storage> = None;
    if let Some(last) = df_r.stdout.lines().map(|s| s.trim()).filter(|s| s.starts_with('/')).last() {
        let cols: Vec<&str> = last.split_whitespace().collect();
        if cols.len() >= 4 {
            let total = cols[1].parse::<u64>().unwrap_or(0) * 1024;
            let used = cols[2].parse::<u64>().unwrap_or(0) * 1024;
            let free = cols[3].parse::<u64>().unwrap_or(0) * 1024;
            if total > 0 {
                storage = Some(Storage {
                    total,
                    used,
                    free,
                    pct: (used as f64 / total as f64 * 100.0).round() as u64,
                });
            }
        }
    }

    let ip_re = Regex::new(r"inet\s+(\d+\.\d+\.\d+\.\d+)").unwrap();
    let lan_ip = ip_re
        .captures(&ip_r.stdout)
        .map(|c| c[1].to_string())
        .or_else(|| {
            let v = pick(&props, &["dhcp.wlan0.ipaddress"]);
            if v.is_empty() { None } else { Some(v) }
        })
        .unwrap_or_default();

    let storage_text = match &storage {
        Some(s) => format!("{} / {}（{}%）", human_size(s.used), human_size(s.total), s.pct),
        None => String::new(),
    };

    Ok(DeviceInfo {
        serial: serial.to_string(),
        brand: pick(&props, &["ro.product.brand", "ro.product.manufacturer"]),
        model: pick(&props, &["ro.product.model", "ro.product.vendor.model"]),
        market_name: pick(&props, &["ro.product.marketname", "ro.config.marketing_name"]),
        device: pick(&props, &["ro.product.device"]),
        android: pick(&props, &["ro.build.version.release"]),
        sdk: pick(&props, &["ro.build.version.sdk"]),
        abi: pick(&props, &["ro.product.cpu.abi"]),
        soc: pick(&props, &["ro.soc.model", "ro.board.platform", "ro.hardware"]),
        resolution,
        resolution_override,
        density,
        density_override,
        battery,
        storage,
        storage_text,
        lan_ip,
        uptime: pick(&props, &["ro.build.date"]),
        fingerprint: pick(&props, &["ro.build.fingerprint"]),
    })
}
