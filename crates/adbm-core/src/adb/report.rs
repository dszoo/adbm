//! 报告导出：环境 Markdown / 一页 HTML / 应用清单 CSV

use crate::adb::{info, perf};
use crate::runner::Adb;
use serde::Serialize;

#[derive(Serialize)]
pub struct EnvReport {
    pub text: String,
    pub stamp: String,
}

fn fmt_stamp() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M").to_string()
}

pub fn env_report(adb: &Adb, serial: &str) -> Result<EnvReport, String> {
    let info = info::device_info(adb, serial)?;
    let stamp = fmt_stamp();
    let level = match info.battery.level {
        Some(v) => format!("{}%", v),
        None => "-".into(),
    };
    let lines = vec![
        "# 测试环境报告".to_string(),
        String::new(),
        format!("- 生成时间：{}", stamp),
        format!(
            "- 设备：{} {}{}",
            info.brand,
            info.model,
            if info.market_name.is_empty() { String::new() } else { format!("（{}）", info.market_name) }
        ),
        format!("- 系统：Android {}（SDK {}）", info.android, info.sdk),
        format!(
            "- 芯片 / ABI：{} / {}",
            if info.soc.is_empty() { "-" } else { &info.soc },
            if info.abi.is_empty() { "-" } else { &info.abi }
        ),
        format!(
            "- 分辨率 / DPI：{}{} / {}",
            if info.resolution.is_empty() { "-" } else { &info.resolution },
            if info.resolution_override.is_empty() {
                String::new()
            } else {
                format!("（当前 {}）", info.resolution_override)
            },
            if info.density.is_empty() { "-" } else { &info.density }
        ),
        format!("- 序列号：{}", serial),
        format!("- 局域网 IP：{}", if info.lan_ip.is_empty() { "-" } else { &info.lan_ip }),
        format!(
            "- 电量：{}{}，{} ℃",
            level,
            if info.battery.charging { "（充电中）" } else { "" },
            if info.battery.temperature.is_empty() { "-".to_string() } else { info.battery.temperature.clone() }
        ),
        format!("- 存储：{}", if info.storage_text.is_empty() { "-" } else { &info.storage_text }),
        format!("- 系统编译：{}", if info.uptime.is_empty() { "-" } else { &info.uptime }),
        format!("- 指纹：{}", if info.fingerprint.is_empty() { "-" } else { &info.fingerprint }),
        String::new(),
        "## 备注".to_string(),
        String::new(),
        "- （在这里补充复现步骤 / 预期结果 / 实际结果）".to_string(),
    ];
    Ok(EnvReport { text: lines.join("\n"), stamp })
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[derive(Serialize)]
pub struct FullReport {
    pub html: String,
    pub stamp: String,
}

pub fn full_report(adb: &Adb, serial: &str) -> FullReport {
    let env = env_report(adb, serial).map(|r| r.text).unwrap_or_else(|_| "环境报告失败".into());
    let apps = crate::adb::apps::list_apps_fast(adb, serial);
    let crashes = perf::crash_list(adb, serial, 20);
    let batt = crate::adb::misc::battery_detail(adb, serial);
    let info = info::device_info(adb, serial).unwrap_or_default();
    let stamp = chrono::Local::now().format("%Y/%m/%d %H:%M:%S").to_string();

    let app_rows: String = apps
        .apps
        .iter()
        .take(500)
        .map(|a| {
            format!(
                "<tr><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
                esc(&a.pkg),
                esc(if a.version_name.is_empty() { &a.version_code } else { &a.version_name }),
                if a.system { "系统" } else { "三方" },
                if a.disabled { "已禁用" } else { "启用" }
            )
        })
        .collect();
    let crash_rows: String = if crashes.is_empty() {
        "<tr><td colspan=\"3\">无记录</td></tr>".to_string()
    } else {
        crashes
            .iter()
            .take(100)
            .map(|c| {
                let msg = if c.message.is_empty() { &c.kind } else { &c.message };
                format!(
                    "<tr><td>{}</td><td>{}</td><td>{}</td></tr>",
                    esc(&c.time),
                    esc(&c.pkg),
                    esc(&msg.chars().take(160).collect::<String>())
                )
            })
            .collect()
    };
    let batt_text = format!("{}% · {}°C · {}", batt.level, batt.temperature_c, batt.health);

    let html = format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>设备测试报告 {model}</title>
<style>
body{{font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:32px;color:#1c2430;background:#f7f9fc}}
h1{{font-size:22px;margin:0 0 4px}}h2{{font-size:16px;margin:28px 0 8px;padding-left:8px;border-left:3px solid #3d8ee8}}
table{{border-collapse:collapse;width:100%;background:#fff;font-size:13px}}
th,td{{border:1px solid #e3e8f0;padding:6px 8px;text-align:left}}th{{background:#f0f4fa}}
.kv{{display:grid;grid-template-columns:120px 1fr;gap:4px 12px;background:#fff;border:1px solid #e3e8f0;border-radius:8px;padding:12px}}
.kv b{{color:#5b6b82;font-weight:500}}
pre{{background:#fff;border:1px solid #e3e8f0;border-radius:8px;padding:12px;white-space:pre-wrap;font-size:12px}}
</style></head><body>
<h1>{model} 测试环境报告</h1>
<div style="color:#6b7a90">生成时间 {stamp} · 序列号 {serial}</div>
<h2>设备</h2>
<div class="kv">
<b>型号</b><span>{model}</span>
<b>品牌</b><span>{brand}</span>
<b>系统</b><span>Android {android}（SDK {sdk}）</span>
<b>分辨率</b><span>{res} @ {density}</span>
<b>ABI</b><span>{abi}</span>
<b>电量</b><span>{batt_text}</span>
<b>存储</b><span>{storage}</span>
</div>
<h2>应用（{app_count} 个，列出前 500）</h2>
<table><tr><th>包名</th><th>版本</th><th>类型</th><th>状态</th></tr>{app_rows}</table>
<h2>崩溃 / ANR（{crash_count} 条）</h2>
<table><tr><th>时间</th><th>包名</th><th>摘要</th></tr>{crash_rows}</table>
<h2>环境明细</h2><pre>{env}</pre>
</body></html>"#,
        model = esc(&info.model),
        brand = esc(&info.brand),
        android = esc(&info.android),
        sdk = esc(&info.sdk),
        res = esc(&info.resolution),
        density = esc(&info.density),
        abi = esc(&info.abi),
        storage = esc(&info.storage_text),
        stamp = esc(&stamp),
        serial = esc(serial),
        app_count = apps.apps.len(),
        crash_count = crashes.len(),
        env = esc(&env),
        batt_text = esc(&batt_text),
    );
    FullReport { html, stamp }
}

#[derive(Serialize)]
pub struct AppCsv {
    pub csv: String,
    pub count: usize,
}

pub fn app_csv(adb: &Adb, serial: &str) -> AppCsv {
    let apps = crate::adb::apps::list_apps_fast(adb, serial);
    let mut lines = vec!["包名,版本名,versionCode,系统应用,已禁用,targetSdk,安装时间".to_string()];
    for a in &apps.apps {
        let row = [
            a.pkg.clone(),
            a.version_name.clone(),
            a.version_code.clone(),
            if a.system { "1".into() } else { "0".into() },
            if a.disabled { "1".into() } else { "0".into() },
            a.target_sdk.clone(),
            a.installed_at.clone(),
        ]
        .iter()
        .map(|v| format!("\"{}\"", v.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(",");
        lines.push(row);
    }
    AppCsv { count: lines.len() - 1, csv: lines.join("\r\n") }
}

/// 截图目录：图片\ADB手机管家 下按日期分文件夹
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shot {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub time: String,
}

pub fn list_shots() -> Vec<Shot> {
    let root = crate::paths::shot_root();
    let mut out: Vec<Shot> = Vec::new();
    let Ok(rd) = std::fs::read_dir(&root) else { return out };
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if !name.to_lowercase().ends_with(".png") {
            continue;
        }
        let meta = e.metadata().ok();
        out.push(Shot {
            name: name.clone(),
            path: p.display().to_string(),
            size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
            time: meta
                .and_then(|m| m.modified().ok())
                .map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default(),
        });
    }
    let mut subs: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            if e.path().is_dir() {
                subs.push(e.path());
            }
        }
    }
    for dir in subs {
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                if !name.to_lowercase().ends_with(".png") {
                    continue;
                }
                let meta = e.metadata().ok();
                out.push(Shot {
                    name,
                    path: p.display().to_string(),
                    size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                    time: meta
                        .and_then(|m| m.modified().ok())
                        .map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_default(),
                });
            }
        }
    }
    out.sort_by(|a, b| b.time.cmp(&a.time));
    out
}

/// 截图：设备存盘 + 拉回本机（PNG 头校验失败时走这条路）
pub fn capture_to_file(adb: &Adb, serial: &str) -> Result<Shot, String> {
    let remote = "/sdcard/adbtool-shot.png";
    adb.shell(serial, &format!("screencap -p {}", remote), crate::runner::RunOpts::t(20_000));
    let dir = crate::paths::shot_root();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = format!("{}.png", crate::paths::stamp());
    let local = dir.join(&name);
    let args: Vec<String> = vec![
        "-s".into(),
        serial.into(),
        "pull".into(),
        remote.into(),
        local.display().to_string(),
    ];
    let r = adb.run(&args, crate::runner::RunOpts::t(60_000));
    let _ = adb.shell(serial, &format!("rm -f {}", remote), crate::runner::RunOpts::t(20000).quiet());
    if !r.ok || !local.exists() {
        return Err(format!("截图保存失败：{}", r.stderr.trim()));
    }
    let size = std::fs::metadata(&local).map(|m| m.len()).unwrap_or(0);
    Ok(Shot {
        name,
        path: local.display().to_string(),
        size,
        time: chrono::Local::now().format("%Y-%m-%d %H:%M").to_string(),
    })
}
