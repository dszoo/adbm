//! 应用管理：列表 / 补全元信息 / 详情 / 安装 / 卸载类操作 / 导出

use crate::runner::{Adb, RunOpts};
use crate::paths;
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppItem {
    pub pkg: String,
    pub apk: String,
    pub system: bool,
    pub disabled: bool,
    pub running: bool,
    pub version_name: String,
    pub version_code: String,
    pub target_sdk: String,
    pub min_sdk: String,
    pub installed_at: String,
    pub code_dir: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppMeta {
    pub version_name: String,
    pub version_code: String,
    pub target_sdk: String,
    pub min_sdk: String,
    pub installed_at: String,
    pub code_dir: String,
}

#[derive(Serialize)]
pub struct AppList {
    pub apps: Vec<AppItem>,
    pub count: usize,
    pub third_party: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDetail {
    pub pkg: String,
    pub version_name: String,
    pub version_code: String,
    pub min_sdk: String,
    pub target_sdk: String,
    pub abi: String,
    pub code_path: String,
    pub data_dir: String,
    pub app_id: String,
    pub installed_at: String,
    pub updated_at: String,
    pub installer: String,
    pub signature: String,
    pub flags: String,
    pub enabled_code: String,
    pub requested: Vec<String>,
    pub granted: Vec<String>,
    pub counts: Vec<(String, u32)>,
}

#[derive(Serialize)]
pub struct ActionResult {
    pub ok: bool,
    pub message: String,
    pub raw: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub phase: String,
    pub file: String,
    pub index: u32,
    pub total: u32,
    pub percent: u32,
    pub transferred: u64,
    pub total_bytes: u64,
    pub speed: f64,
    pub message: String,
    pub ok: bool,
    pub final_: bool,
}

#[derive(Serialize)]
pub struct InstallItem {
    pub file: String,
    pub ok: bool,
    pub message: String,
}

// ---------------------------------------------------------------- 解析

struct PkgRow {
    pkg: String,
    apk: String,
    code: String,
}

fn parse_pkg_list(text: &str) -> Vec<PkgRow> {
    let mut out = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        let Some(body) = t.strip_prefix("package:") else { continue };
        let mut body = body.to_string();
        let mut code = String::new();
        if let Some(i) = body.rfind(" versionCode:") {
            code = body[i + " versionCode:".len()..].trim().to_string();
            body.truncate(i);
        }
        let (apk, pkg) = match body.rfind('=') {
            Some(i) => (body[..i].to_string(), body[i + 1..].trim().to_string()),
            None => (String::new(), body.trim().to_string()),
        };
        if !pkg.is_empty() {
            out.push(PkgRow { pkg, apk: apk.trim().to_string(), code });
        }
    }
    out
}

fn parse_name_set(text: &str) -> HashSet<String> {
    let mut set = HashSet::new();
    for line in text.lines() {
        let t = line.trim();
        let Some(body) = t.strip_prefix("package:") else { continue };
        let name = match body.rfind(" versionCode:") {
            Some(i) => body[..i].trim(),
            None => body.trim(),
        };
        set.insert(name.to_string());
    }
    set
}

/// 快速列表：3 条轻量命令（1–3 秒）先让界面出结果
pub fn list_apps_fast(adb: &Adb, serial: &str) -> AppList {
    let third_r = adb.shell(serial, "pm list packages -3 -f --show-versioncode --user 0", RunOpts::t(40_000));
    let sys_r = adb.shell(serial, "pm list packages -s --show-versioncode --user 0", RunOpts::t(40_000));
    let dis_r = adb.shell(serial, "pm list packages -d --user 0", RunOpts::t(40_000));

    let third = parse_pkg_list(&third_r.stdout);
    let syslist = parse_pkg_list(&sys_r.stdout);
    let disabled = parse_name_set(&dis_r.stdout);

    let mut running: HashSet<String> = HashSet::new();
    let ps_r = adb.shell(serial, "ps -A -o NAME", RunOpts::t(15_000));
    for line in ps_r.stdout.lines() {
        let name = line.trim();
        if name.is_empty() || name == "NAME" {
            continue;
        }
        running.insert(name.split(':').next().unwrap_or(name).to_string());
    }

    let mut apps: Vec<AppItem> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |row: &PkgRow, system: bool, apps: &mut Vec<AppItem>| {
        if !seen.insert(row.pkg.clone()) {
            return;
        }
        apps.push(AppItem {
            pkg: row.pkg.clone(),
            apk: row.apk.clone(),
            system,
            disabled: disabled.contains(&row.pkg),
            running: running.contains(&row.pkg),
            version_name: String::new(),
            version_code: row.code.clone(),
            target_sdk: String::new(),
            min_sdk: String::new(),
            installed_at: String::new(),
            code_dir: String::new(),
        });
    };
    for r in &third {
        push(r, false, &mut apps);
    }
    for r in &syslist {
        push(r, true, &mut apps);
    }
    apps.sort_by(|a, b| a.pkg.cmp(&b.pkg));
    AppList { third_party: third.len(), count: apps.len(), apps }
}

/// 后台补全：一次 dumpsys package packages（10s 级）
pub fn apps_meta(adb: &Adb, serial: &str) -> HashMap<String, AppMeta> {
    let r = adb.shell(serial, "dumpsys package packages", RunOpts::t(180_000));
    let mut out: HashMap<String, AppMeta> = HashMap::new();
    let head = Regex::new(r"^ {2}Package \[([^\]]+)\]").unwrap();
    let mut cur: Option<String> = None;
    let mut meta = AppMeta::default();
    for line in r.stdout.lines() {
        if let Some(c) = head.captures(line) {
            if let Some(k) = cur.take() {
                out.insert(k, meta.clone());
            }
            cur = Some(c[1].to_string());
            meta = AppMeta::default();
            continue;
        }
        let t = line.trim();
        if meta.version_name.is_empty() {
            if let Some(v) = t.strip_prefix("versionName=") {
                meta.version_name = v.trim().to_string();
                continue;
            }
        }
        if meta.version_code.is_empty() {
            if let Some(v) = t.strip_prefix("versionCode=") {
                let mut it = v.split_whitespace();
                meta.version_code = it.next().unwrap_or("").to_string();
                for tok in it {
                    if let Some(x) = tok.strip_prefix("targetSdk=") {
                        meta.target_sdk = x.to_string();
                    }
                    if let Some(x) = tok.strip_prefix("minSdk=") {
                        meta.min_sdk = x.to_string();
                    }
                }
                continue;
            }
        }
        if meta.installed_at.is_empty() {
            if let Some(v) = t.strip_prefix("firstInstallTime=") {
                meta.installed_at = v.trim().to_string();
                continue;
            }
        }
        if meta.code_dir.is_empty() {
            if let Some(v) = t.strip_prefix("codePath=") {
                meta.code_dir = v.trim().to_string();
            }
        }
    }
    if let Some(k) = cur {
        out.insert(k, meta);
    }
    out
}

pub fn app_detail(adb: &Adb, serial: &str, pkg: &str) -> Result<AppDetail, String> {
    let r = adb.shell(serial, &format!("dumpsys package {}", pkg), RunOpts::t(45_000));
    let text = format!("{}\n{}", r.stdout, r.stderr);
    if !text.contains(&format!("Package [{}]", pkg)) {
        return Err("读取失败：设备上没有这个包，或 dumpsys 输出异常".into());
    }

    let grab = |re: &str| -> String {
        Regex::new(re)
            .ok()
            .and_then(|r| r.captures(&text))
            .map(|c| c[1].trim().to_string())
            .unwrap_or_default()
    };

    let mut requested: Vec<String> = Vec::new();
    let mut granted: Vec<String> = Vec::new();
    let mut counts: HashMap<&'static str, HashSet<String>> = HashMap::new();
    let comp_re = Regex::new(r"^\s+[0-9a-f]+\s+([\w.]+)/([\w.$]+)").unwrap();
    let mut section = String::new();
    for raw in text.lines() {
        let t = raw.trim();
        if !raw.starts_with(' ') && t.ends_with(':') && t.chars().next().map(|c| c.is_alphabetic()).unwrap_or(false) {
            section = match t {
                "Activity Resolver Table:" => "activity".into(),
                "Service Resolver Table:" => "service".into(),
                "Receiver Resolver Table:" => "receiver".into(),
                "Provider Resolver Table:" => "provider".into(),
                _ => String::new(),
            };
            continue;
        }
        if !section.is_empty() {
            if let Some(c) = comp_re.captures(raw) {
                if &c[1] == pkg {
                    counts.entry(static_key(&section)).or_default().insert(c[2].to_string());
                }
            }
        }
    }

    let mut mode = "";
    for raw in text.lines() {
        let t = raw.trim();
        match t {
            "requested permissions:" => {
                mode = "req";
                continue;
            }
            "install permissions:" => {
                mode = "inst";
                continue;
            }
            _ => {}
        }
        if t.starts_with("runtime permissions")
            || t.starts_with("User ")
            || t.starts_with("disabledComponents:")
            || t.starts_with("enabledComponents:")
            || t.starts_with("forceQueryable")
            || t == "Queries:"
        {
            mode = "";
            continue;
        }
        if mode == "req" {
            if t.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.') && !t.is_empty() {
                requested.push(t.to_string());
            } else if t.is_empty() {
                mode = "";
            }
        } else if mode == "inst" {
            if let Some((name, rest)) = t.split_once(": granted=") {
                if rest.starts_with("true") && !name.is_empty() {
                    granted.push(name.to_string());
                }
            } else if t.is_empty() {
                mode = "";
            }
        }
    }

    let mut counts_vec: Vec<(String, u32)> = vec![
        ("activity".into(), 0),
        ("service".into(), 0),
        ("receiver".into(), 0),
        ("provider".into(), 0),
    ];
    for (i, (k, _)) in counts_vec.clone().iter().enumerate() {
        if let Some(s) = counts.get(k.as_str()) {
            counts_vec[i].1 = s.len() as u32;
        }
    }

    Ok(AppDetail {
        pkg: pkg.to_string(),
        version_name: grab(r"versionName=(\S+)"),
        version_code: grab(r"versionCode=(\d+)"),
        min_sdk: grab(r"minSdk=(\d+)"),
        target_sdk: grab(r"targetSdk=(\d+)"),
        abi: grab(r"primaryCpuAbi=(\S+)"),
        code_path: grab(r"codePath=(\S+)"),
        data_dir: grab(r"dataDir=(\S+)"),
        app_id: grab(r"appId=(\d+)"),
        installed_at: grab(r"firstInstallTime=(.+)"),
        updated_at: grab(r"lastUpdateTime=(.+)"),
        installer: grab(r"installerPackageName=(\S+)"),
        signature: grab(r"signatures:\[([0-9a-f, ]+)\]"),
        flags: grab(r"(?m)^\s+flags=\[([^\]]*)\]"),
        enabled_code: grab(r"User 0:[^\n]*enabled=(\d)"),
        requested,
        granted,
        counts: counts_vec,
    })
}

fn static_key(s: &str) -> &'static str {
    match s {
        "activity" => "activity",
        "service" => "service",
        "receiver" => "receiver",
        _ => "provider",
    }
}

/// 应用操作：卸载 / 禁用 / 启用 / 强停 / 清数据 / 启动 / 恢复
pub fn app_action(adb: &Adb, serial: &str, pkg: &str, action: &str) -> Result<ActionResult, String> {
    let tail: Vec<String> = match action {
        "uninstall" => vec!["uninstall".into(), "--user".into(), "0".into(), pkg.into()],
        "uninstallKeep" => vec!["uninstall".into(), "--user".into(), "0".into(), "-k".into(), pkg.into()],
        "disable" => vec!["shell".into(), "pm".into(), "disable-user".into(), "--user".into(), "0".into(), pkg.into()],
        "enable" => vec!["shell".into(), "pm".into(), "enable".into(), pkg.into()],
        "forceStop" => vec!["shell".into(), "am".into(), "force-stop".into(), pkg.into()],
        "clear" => vec!["shell".into(), "pm".into(), "clear".into(), pkg.into()],
        "launch" => vec![
            "shell".into(),
            "monkey".into(),
            "-p".into(),
            pkg.into(),
            "-c".into(),
            "android.intent.category.LAUNCHER".into(),
            "1".into(),
        ],
        "killBg" => vec!["shell".into(), "am".into(), "kill".into(), pkg.into()],
        "reset" => vec!["shell".into(), "pm".into(), "install-existing".into(), pkg.into()],
        other => return Err(format!("不支持的操作：{}", other)),
    };
    let mut args: Vec<String> = vec!["-s".into(), serial.into()];
    args.extend(tail);
    let r = adb.run(&args, RunOpts::t(60_000));
    let msg = r.all();
    let low = msg.to_lowercase();
    let failed = ["failure", "error", "exception", "not found", "denied"]
        .iter()
        .any(|k| low.contains(k));
    Ok(ActionResult { ok: r.ok && !failed, message: msg.clone(), raw: msg })
}

/// 导出 APK（含 split），落到「下载\ADB手机管家-APK」
pub fn export_apk(adb: &Adb, serial: &str, pkg: &str, dest_dir: Option<&str>) -> Result<Vec<String>, String> {
    let r = adb.shell(serial, &format!("pm path {}", pkg), RunOpts::t(15_000));
    let paths_found: Vec<String> = r
        .stdout
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:").map(|s| s.trim().to_string()))
        .collect();
    if paths_found.is_empty() {
        return Err("无法获取 APK 路径（系统应用或权限不足）".into());
    }
    let dir = match dest_dir {
        Some(d) if !d.is_empty() => std::path::PathBuf::from(d),
        _ => paths::apk_export_root(),
    };
    paths::ensure_dir(&dir).map_err(|e| e.to_string())?;
    let multi = paths_found.len() > 1;
    let mut saved = Vec::new();
    for p in &paths_found {
        let base = Path::new(p).file_name().and_then(|s| s.to_str()).unwrap_or("base.apk");
        let name = if multi { format!("{}-{}", pkg, base) } else { format!("{}.apk", pkg) };
        let dest = dir.join(name);
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "pull".into(),
            p.clone(),
            dest.display().to_string(),
        ];
        let rr = adb.run(&args, RunOpts::t(300_000));
        if rr.ok {
            saved.push(dest.display().to_string());
        }
    }
    if saved.is_empty() {
        return Err("导出失败：pull 没有成功".into());
    }
    Ok(saved)
}

pub fn pid_of(adb: &Adb, serial: &str, pkg: &str) -> String {
    let r = adb.shell(serial, &format!("pidof {}", pkg), RunOpts::t(8000));
    r.stdout.split_whitespace().next().unwrap_or("").to_string()
}

// ---------------------------------------------------------------- 安装

fn stat_remote_size(adb: &Adb, serial: &str, remote: &str) -> u64 {
    let args: Vec<String> = vec![
        "-s".into(),
        serial.into(),
        "shell".into(),
        format!("stat -c %s {}", remote),
    ];
    let r = adb.run(&args, RunOpts::t(5000).quiet());
    r.stdout.trim().parse::<u64>().unwrap_or(0)
}

/// 单个 APK：push 到设备临时目录（按实际落盘字节报进度）→ pm install -r -g → 删临时
pub fn install_apk(
    adb: &Adb,
    serial: &str,
    files: &[String],
    split: bool,
    total_hint: u32,
    index_hint: u32,
    cb: &dyn Fn(InstallProgress),
) -> Vec<InstallItem> {
    let file_count = files.len() as u32;
    let total = if total_hint > 0 { total_hint } else { file_count };
    let offset = if index_hint > 0 { index_hint - 1 } else { 0 };
    let mut results: Vec<InstallItem> = Vec::new();

    if split && file_count > 1 {
        let label = files
            .iter()
            .map(|f| Path::new(f).file_name().and_then(|s| s.to_str()).unwrap_or(f.as_str()).to_string())
            .collect::<Vec<_>>()
            .join(" + ");
        let idx = offset + 1;
        cb(InstallProgress {
            phase: "install".into(),
            file: label.clone(),
            index: idx,
            total,
            percent: 0,
            transferred: 0,
            total_bytes: 0,
            speed: 0.0,
            message: String::new(),
            ok: false,
            final_: false,
        });
        let mut args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "install-multiple".into(),
            "-r".into(),
            "-g".into(),
        ];
        args.extend(files.iter().cloned());
        let r = adb.run(&args, RunOpts::t(600_000));
        let msg = r.all();
        let ok = r.ok && !msg.contains("Failure");
        cb(InstallProgress {
            phase: "done".into(),
            file: label.clone(),
            index: idx,
            total,
            percent: 100,
            transferred: 0,
            total_bytes: 0,
            speed: 0.0,
            message: msg.clone(),
            ok,
            final_: true,
        });
        results.push(InstallItem { file: label, ok, message: msg });
        return results;
    }

    let mut done_count = 0u32;
    for (i, f) in files.iter().enumerate() {
        let i = i as u32;
        let idx = offset + i + 1;
        let name = Path::new(f)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(f.as_str())
            .to_string();
        let total_bytes = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
        let remote = format!(
            "/data/local/tmp/adbmanager-install-{}-{}.apk",
            chrono::Local::now().timestamp_millis(),
            i
        );
        let base_percent = ((i as f64 / total as f64) * 100.0).round() as u32;

        cb(InstallProgress {
            phase: "push".into(),
            file: name.clone(),
            index: idx,
            total,
            percent: base_percent,
            transferred: 0,
            total_bytes,
            speed: 0.0,
            message: String::new(),
            ok: false,
            final_: false,
        });

        let push_args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "push".into(),
            f.clone(),
            remote.clone(),
        ];
        let mut transferred: u64 = 0;
        let mut prev_bytes: u64 = 0;
        let mut prev_at = std::time::Instant::now();
        let mut speed = 0.0f64;

        let push_r = std::thread::scope(|s| {
            let h = s.spawn(|| adb.run(&push_args, RunOpts::t(600_000).kind("apk-push")));
            while !h.is_finished() {
                let n = stat_remote_size(adb, serial, &remote);
                if n > transferred {
                    transferred = n;
                }
                let now = std::time::Instant::now();
                let dt = now.duration_since(prev_at).as_secs_f64();
                if dt >= 0.6 {
                    speed = ((transferred.saturating_sub(prev_bytes)) as f64 / dt).max(0.0);
                    prev_bytes = transferred;
                    prev_at = now;
                }
                let part = if total_bytes > 0 {
                    (transferred as f64 / total_bytes as f64).min(1.0)
                } else {
                    0.0
                };
                cb(InstallProgress {
                    phase: "push".into(),
                    file: name.clone(),
                    index: idx,
                    total,
                    percent: (base_percent as f64 + part * (90.0 / total as f64)).min(99.0) as u32,
                    transferred,
                    total_bytes,
                    speed,
                    message: String::new(),
                    ok: false,
                    final_: false,
                });
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            h.join().unwrap()
        });

        if !push_r.ok {
            let msg = if push_r.stderr.trim().is_empty() {
                push_r.stdout.trim().to_string()
            } else {
                push_r.stderr.trim().to_string()
            };
            let _ = adb.run(
                &vec![
                    "-s".into(),
                    serial.into(),
                    "shell".into(),
                    format!("rm -f {}", remote),
                ],
                RunOpts::t(10_000).quiet(),
            );
            cb(InstallProgress {
                phase: "error".into(),
                file: name.clone(),
                index: idx,
                total,
                percent: base_percent,
                transferred,
                total_bytes,
                speed,
                message: msg.clone(),
                ok: false,
                final_: false,
            });
            results.push(InstallItem { file: name, ok: false, message: msg });
            continue;
        }

        cb(InstallProgress {
            phase: "install".into(),
            file: name.clone(),
            index: idx,
            total,
            percent: (((i as f64 + 0.92) / total as f64) * 100.0).round() as u32,
            transferred: total_bytes,
            total_bytes,
            speed,
            message: String::new(),
            ok: false,
            final_: false,
        });

        let inst_r = adb.run(
            &vec![
                "-s".into(),
                serial.into(),
                "shell".into(),
                format!("pm install -r -g {}", remote),
            ],
            RunOpts::t(600_000).kind("apk-install"),
        );
        // 临时包必须清掉，否则一直占设备空间
        let _ = adb.run(
            &vec![
                "-s".into(),
                serial.into(),
                "shell".into(),
                format!("rm -f {}", remote),
            ],
            RunOpts::t(10_000).quiet(),
        );

        let msg = inst_r.all();
        let ok = inst_r.ok && msg.contains("Success");
        if ok {
            done_count += 1;
        } else {
            cb(InstallProgress {
                phase: "error".into(),
                file: name.clone(),
                index: idx,
                total,
                percent: (((i as f64 + 0.92) / total as f64) * 100.0).round() as u32,
                transferred: total_bytes,
                total_bytes,
                speed,
                message: msg.clone(),
                ok: false,
                final_: false,
            });
        }
        results.push(InstallItem { file: name, ok, message: msg });
    }

    cb(InstallProgress {
        phase: "done".into(),
        file: String::new(),
        index: offset + file_count,
        total,
        percent: 100,
        transferred: 0,
        total_bytes: 0,
        speed: 0.0,
        message: String::new(),
        ok: done_count == file_count,
        final_: true,
    });
    results
}
