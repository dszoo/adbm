//! 应用自更新：GitHub release 检查 → 按形态取资产 → 下载（多镜像）→ 安装 / 便携版原地替换

use crate::paths;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub const REPO: &str = "dszoo/adbm";
const API: &str = "https://api.github.com/repos/dszoo/adbm/releases/latest";
const MIRRORS: [&str; 3] = ["", "https://ghfast.top/", "https://gh-proxy.com/"];

#[derive(Serialize, Clone, Debug, Default)]
pub struct AssetInfo {
    pub name: String,
    pub size: u64,
    pub downloads: u64,
    pub url: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub repo: String,
    pub current: String,
    pub latest: String,
    pub mode: String,
    pub primary: Option<AssetInfo>,
    pub has_update: bool,
    pub title: String,
    pub notes: String,
    pub url: String,
    pub published_at: String,
    pub setup: Option<AssetInfo>,
    pub portable: Option<AssetInfo>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    pub path: String,
    pub name: String,
    pub version: String,
    pub size: u64,
    pub kind: String,
    pub in_app_dir: bool,
}

type ProgressCb = Box<dyn Fn(Value) + Send + Sync>;
static PROGRESS: Mutex<Option<ProgressCb>> = Mutex::new(None);
static JOB: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();

pub fn set_progress(f: ProgressCb) {
    *PROGRESS.lock().unwrap() = Some(f);
}

fn emit(v: Value) {
    if let Some(cb) = PROGRESS.lock().unwrap().as_ref() {
        cb(v);
    }
}

fn job() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    JOB.get_or_init(|| Mutex::new(None))
}

pub fn cmp_ver(a: &str, b: &str) -> i32 {
    let pa: Vec<i64> = a.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect();
    let pb: Vec<i64> = b.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return if x > y { 1 } else { -1 };
        }
    }
    0
}

fn proxy(raw: &str, mirror: &str) -> String {
    let m = mirror.trim();
    if m.is_empty() {
        raw.to_string()
    } else {
        format!("{}/{}", m.trim_end_matches('/'), raw)
    }
}

fn get_json(url: &str, timeout_s: u64) -> Result<Value, String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(timeout_s)).build();
    let resp = agent
        .get(url)
        .set("User-Agent", "ADB-Manager")
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    resp.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
    serde_json::from_slice(&buf).map_err(|e| format!("解析 GitHub 返回失败：{}", e))
}

fn get_json_mirror(raw: &str) -> Result<Value, String> {
    let mut last = String::new();
    for m in MIRRORS {
        match get_json(&proxy(raw, m), 15) {
            Ok(v) => return Ok(v),
            Err(e) => last = e,
        }
    }
    Err(format!("连不上 GitHub（已试过直连和内置加速）：{}", last))
}

fn asset_kind(name: &str) -> Option<&'static str> {
    let n = name.to_ascii_lowercase();
    if !n.ends_with(".exe") {
        return None;
    }
    if n.contains("portable") {
        Some("portable")
    } else if n.contains("setup") {
        Some("setup")
    } else {
        None
    }
}

fn asset_info(a: &Value) -> AssetInfo {
    AssetInfo {
        name: a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
        downloads: a.get("download_count").and_then(|v| v.as_u64()).unwrap_or(0),
        url: a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    }
}

/// 当前形态：便携版（环境变量注入） / 安装版 / 开发运行
pub fn runtime_kind() -> String {
    if std::env::var_os("PORTABLE_EXECUTABLE_FILE").is_some()
        || std::env::var_os("PORTABLE_EXECUTABLE_DIR").is_some()
    {
        return "portable".into();
    }
    if std::env::var_os("ADBM_DEV").is_some() {
        return "dev".into();
    }
    "setup".into()
}

pub fn check(current: &str) -> Result<UpdateInfo, String> {
    let mode = runtime_kind();
    let j = get_json_mirror(API)?;
    let latest = j.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim_start_matches('v').to_string();
    let assets: Vec<AssetInfo> = j
        .get("assets")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().map(asset_info).collect())
        .unwrap_or_default();
    let setup = assets.iter().find(|a| asset_kind(&a.name) == Some("setup")).cloned();
    let portable = assets.iter().find(|a| asset_kind(&a.name) == Some("portable")).cloned();
    let primary = if mode == "portable" { portable.clone() } else { setup.clone() };
    Ok(UpdateInfo {
        repo: REPO.into(),
        current: current.to_string(),
        latest: latest.clone(),
        mode,
        primary,
        has_update: !latest.is_empty() && cmp_ver(&latest, current) > 0,
        title: j.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        notes: j.get("body").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        url: j.get("html_url").and_then(|v| v.as_str()).unwrap_or("https://github.com/dszoo/adbm/releases/latest").to_string(),
        published_at: j.get("published_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        setup,
        portable,
    })
}

fn fmt_mb(n: u64) -> String {
    format!("{:.1} MB", n as f64 / 1048576.0)
}

fn stream_once(url: &str, dest: &Path, expect_size: u64, ver: &str, abort: &Arc<AtomicBool>) -> Result<u64, String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(30)).build();
    let resp = agent.get(url).set("User-Agent", "ADB-Manager").call().map_err(|e| e.to_string())?;
    let total = resp.header("content-length").and_then(|s| s.parse::<u64>().ok()).unwrap_or(expect_size);
    let mut out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    let mut buf = [0u8; 65536];
    let mut got: u64 = 0;
    let mut last_at = std::time::Instant::now();
    loop {
        if abort.load(Ordering::SeqCst) {
            return Err("已取消下载".into());
        }
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        std::io::Write::write_all(&mut out, &buf[..n]).map_err(|e| e.to_string())?;
        got += n as u64;
        if last_at.elapsed().as_millis() > 200 {
            last_at = std::time::Instant::now();
            emit(json!({"phase": "download", "version": ver, "got": got, "total": total, "pct": if total > 0 { got * 100 / total } else { 0 }}));
        }
    }
    if total > 0 && got < total {
        return Err(format!("连接中断（{} / {}）", fmt_mb(got), fmt_mb(total)));
    }
    Ok(got)
}

fn download_asset(url: &str, dest: &Path, expect_size: u64, ver: &str, abort: &Arc<AtomicBool>) -> Result<u64, String> {
    let mut last = String::new();
    for m in MIRRORS {
        match stream_once(&proxy(url, m), dest, expect_size, ver, abort) {
            Ok(n) => return Ok(n),
            Err(e) => {
                if abort.load(Ordering::SeqCst) {
                    return Err("已取消下载".into());
                }
                last = e;
                let _ = std::fs::remove_file(dest);
            }
        }
    }
    Err(format!("下载失败（已试过直连和内置加速）：{}", last))
}

fn downloads_dir() -> PathBuf {
    paths::downloads_dir()
}

pub fn download_dir(kind: &str) -> PathBuf {
    let k = if kind == "portable" || kind == "setup" {
        kind.to_string()
    } else if runtime_kind() == "portable" {
        "portable".into()
    } else {
        "setup".into()
    };
    if k == "portable" {
        if let Ok(pd) = std::env::var("PORTABLE_EXECUTABLE_DIR") {
            let p = PathBuf::from(pd);
            if is_writable(&p) {
                return p;
            }
        }
    }
    downloads_dir()
}

fn is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".adbm-write-{}", chrono::Local::now().timestamp_millis()));
    match std::fs::write(&probe, b"x") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn open_download_dir() -> Result<bool, String> {
    let dir = download_dir("");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Command::new("explorer")
        .arg(dir.display().to_string())
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

pub fn download(current: &str, kind: &str) -> Result<DownloadInfo, String> {
    {
        let mut g = job().lock().unwrap();
        if g.is_some() {
            return Err("已经在下载了".into());
        }
        *g = Some(Arc::new(AtomicBool::new(false)));
    }
    let abort = job().lock().unwrap().clone().unwrap();
    let auto = if runtime_kind() == "portable" { "portable" } else { "setup" };
    let k = if kind == "portable" || kind == "setup" { kind.to_string() } else { auto.to_string() };
    let result = (|| -> Result<DownloadInfo, String> {
        emit(json!({"phase": "meta"}));
        let rel = check(current)?;
        if !rel.has_update {
            return Err(format!("已经是最新版本（v{}）", rel.current));
        }
        let asset = if k == "portable" { rel.portable.clone() } else { rel.setup.clone() };
        let Some(asset) = asset else {
            return Err(format!("这个版本没找到{}", if k == "portable" { "便携版" } else { "安装包" }));
        };
        let dir = download_dir(&k);
        let in_app_dir = runtime_kind() == "portable" && dir != downloads_dir();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let dest = dir.join(&asset.name);
        let part = dir.join(format!("{}.part", asset.name));
        emit(json!({"phase": "download", "version": rel.latest, "got": 0, "total": asset.size, "pct": 0}));
        if let Err(e) = download_asset(&asset.url, &part, asset.size, &rel.latest, &abort) {
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
        let _ = std::fs::remove_file(&dest);
        std::fs::rename(&part, &dest).map_err(|e| format!("保存失败：{}", e))?;
        let data = DownloadInfo {
            path: dest.display().to_string(),
            name: asset.name.clone(),
            version: rel.latest.clone(),
            size: asset.size,
            kind: k.clone(),
            in_app_dir,
        };
        emit(json!({"phase": "done", "path": data.path, "name": data.name, "version": data.version, "size": data.size, "kind": data.kind, "inAppDir": data.in_app_dir}));
        Ok(data)
    })();
    let aborted = abort.load(Ordering::SeqCst);
    *job().lock().unwrap() = None;
    match &result {
        Ok(_) => {}
        Err(e) => emit(json!({"phase": if aborted { "cancel" } else { "error" }, "error": e})),
    }
    result
}

pub fn cancel() -> bool {
    if let Some(a) = job().lock().unwrap().as_ref() {
        a.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

/// 只允许运行「下载目录里、名字像我们的安装包」的 exe
pub fn install(file: &str) -> Result<bool, String> {
    let p = PathBuf::from(file);
    let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let lower = name.to_ascii_lowercase();
    let ok_name = (lower.starts_with("adbm-") && lower.ends_with("-setup.exe"))
        || regex::Regex::new(r"(?i)^(?:adbm-setup-|ADBManager-).+\.exe$").unwrap().is_match(&name);
    if !ok_name {
        return Err("只能安装从本页下载的安装包".into());
    }
    let dl = downloads_dir();
    let dir = p.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    if !dir.exists() {
        return Err("安装包不在下载目录里".into());
    }
    if dir != dl && !(runtime_kind() == "portable" && std::env::var("PORTABLE_EXECUTABLE_DIR").map(|d| PathBuf::from(d) == dir).unwrap_or(false)) {
        return Err("安装包不在下载目录里".into());
    }
    if !p.exists() {
        return Err("安装包不存在，请重新下载".into());
    }
    Command::new(&p)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("启动安装包失败：{}", e))?;
    Ok(true)
}

pub fn reveal(file: &str) -> Result<bool, String> {
    if file.is_empty() || !Path::new(file).exists() {
        return Err("文件不存在，请重新下载".into());
    }
    Command::new("explorer")
        .arg(format!("/select,{}", file))
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

fn portable_target() -> Option<PathBuf> {
    let f = std::env::var_os("PORTABLE_EXECUTABLE_FILE")?;
    let p = PathBuf::from(f);
    if p.exists() {
        std::fs::canonicalize(&p).ok().or(Some(p))
    } else {
        None
    }
}

const REPLACE_VBS: &str = "' ADB 手机管家 便携版自我替换\r\n\
Option Explicit\r\n\
Dim fso, sh, nw, tg, i, ok\r\n\
Set fso = CreateObject(\"Scripting.FileSystemObject\")\r\n\
Set sh = CreateObject(\"WScript.Shell\")\r\n\
nw = WScript.Arguments(0)\r\n\
tg = WScript.Arguments(1)\r\n\
ok = False\r\n\
For i = 1 To 400\r\n\
  On Error Resume Next\r\n\
  fso.CopyFile nw, tg, True\r\n\
  If Err.Number = 0 Then ok = True\r\n\
  Err.Clear\r\n\
  On Error GoTo 0\r\n\
  If ok Then Exit For\r\n\
  WScript.Sleep 300\r\n\
Next\r\n\
If ok Then\r\n\
  On Error Resume Next\r\n\
  fso.DeleteFile nw, True\r\n\
  On Error GoTo 0\r\n\
End If\r\n\
WScript.Sleep 500\r\n\
On Error Resume Next\r\n\
sh.Run Chr(34) & tg & Chr(34), 1, False\r\n\
fso.DeleteFile WScript.ScriptFullName, True\r\n";

/// 便携版一键原地替换：留一个 wscript 帮手在后台，等本进程退出后覆盖并重启
pub fn apply_portable(file: &str) -> Result<bool, String> {
    if file.is_empty() || !Path::new(file).exists() {
        return Err("安装文件不存在，请重新下载".into());
    }
    let target = portable_target().ok_or("当前不是便携版，无法原地替换")?;
    let from = std::fs::canonicalize(file).map_err(|e| e.to_string())?;
    if from == target {
        return Err("新旧文件是同一个，无需替换".into());
    }
    if from.parent() != target.parent() {
        return Err("新文件不在程序目录里，只能手动替换".into());
    }
    let vbs = paths::temp_dir().join(format!("adbm-update-{}.vbs", chrono::Local::now().timestamp_millis()));
    std::fs::write(&vbs, REPLACE_VBS).map_err(|e| format!("写替换脚本失败：{}", e))?;
    let wscript = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()))
        .join("System32")
        .join("wscript.exe");
    Command::new(wscript)
        .arg(&vbs)
        .arg(&from)
        .arg(&target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动替换程序：{}", e))?;
    Ok(true)
}
