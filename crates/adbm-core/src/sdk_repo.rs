//! Android SDK 组件下载器（不走 sdkmanager）：直读 Google 仓库清单 XML，
//! 选 Windows x64 的 zip，边下边算 sha1，系统 tar 解压后落到 sdkmanager 同款目录。

use crate::paths;
use serde::Serialize;
use serde_json::{json, Value};
use sha1::Digest;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const XML_NAME: &str = "repository2-3.xml";
const MIRRORS: [&str; 2] = [
    "https://dl.google.com/android/repository/",
    "https://mirrors.cloud.tencent.com/AndroidSDK/",
];
const CACHE_TTL_MS: i64 = 6 * 60 * 60 * 1000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Family {
    pub id: String,
    pub label: String,
    pub hint: String,
}

fn families() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![
        ("platform-tools", "平台工具", "adb、fastboot"),
        ("build-tools", "构建工具", "aapt2、apksigner、zipalign"),
        ("platforms", "平台", "android.jar，按 API 版本"),
        ("emulator", "模拟器", "emulator.exe"),
        ("cmdline-tools", "命令行工具", "sdkmanager 等"),
    ]
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PkgRow {
    pub path: String,
    pub family: String,
    pub name: String,
    pub version: String,
    pub preview: bool,
    pub channel: i64,
    pub api: i64,
    pub size: u64,
    pub sha1: String,
    pub url: String,
    pub installed: String,
    pub installed_dir: String,
    pub state: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub sdk: String,
    pub families: Vec<Family>,
    pub rows: Vec<PkgRow>,
    pub cached: bool,
    pub stale: bool,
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

fn cache_file() -> PathBuf {
    paths::app_data_dir().join("cache").join("sdk-repository.xml")
}

fn fetch_text(url: &str, timeout_s: u64) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(timeout_s)).build();
    let resp = agent.get(url).set("User-Agent", "ADB-Manager").call().map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    resp.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&buf).to_string())
}

fn repo_xml(force: bool) -> Result<(String, bool, bool), String> {
    let file = cache_file();
    let fresh = std::fs::metadata(&file)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            let now = std::time::SystemTime::now();
            now.duration_since(t).map(|d| (d.as_millis() as i64) < CACHE_TTL_MS).unwrap_or(false)
        })
        .unwrap_or(false);
    if fresh && !force {
        if let Ok(xml) = std::fs::read_to_string(&file) {
            return Ok((xml, true, false));
        }
    }
    let mut last = String::new();
    for base in MIRRORS {
        match fetch_text(&format!("{}{}", base, XML_NAME), 20) {
            Ok(xml) => {
                if !xml.contains("<remotePackage") {
                    last = "返回内容不是仓库清单".into();
                    continue;
                }
                if let Some(dir) = file.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(&file, &xml);
                return Ok((xml, false, false));
            }
            Err(e) => last = e,
        }
    }
    if let Ok(xml) = std::fs::read_to_string(&file) {
        return Ok((xml, true, true));
    }
    Err(format!("取不到 SDK 仓库清单（已试直连与镜像）：{}", last))
}

fn tag_text(block: &str, tag: &str) -> String {
    let re = regex::Regex::new(&format!("<{}>([\\s\\S]*?)</{}>", tag, tag)).unwrap();
    re.captures(block).map(|c| c[1].trim().to_string()).unwrap_or_default()
}

fn tag_num(block: &str, tag: &str) -> i64 {
    tag_text(block, tag).parse().unwrap_or(0)
}

fn parse_revision(body: &str) -> (String, bool) {
    let re = regex::Regex::new("<revision>([\\s\\S]*?)</revision>").unwrap();
    let r = re.captures(body).map(|c| c[1].to_string()).unwrap_or_default();
    let major = tag_num(&r, "major");
    let minor = tag_num(&r, "minor");
    let micro = tag_num(&r, "micro");
    let preview = r.contains("<preview>");
    let text = if micro > 0 {
        format!("{}.{}.{}", major, minor, micro)
    } else {
        format!("{}.{}", major, minor)
    };
    (text, preview)
}

fn pick_archive(body: &str) -> Option<(String, u64, String)> {
    for block in body.split("<archive>").skip(1) {
        let b = block.split("</archive>").next().unwrap_or("");
        let os = tag_text(b, "host-os").to_lowercase();
        let arch = tag_text(b, "host-arch").to_lowercase();
        if !os.is_empty() && os != "windows" {
            continue;
        }
        if !arch.is_empty() && arch != "x64" {
            continue;
        }
        let url = tag_text(b, "url");
        if url.is_empty() {
            continue;
        }
        let sha1 = regex::Regex::new(r"<checksum[^>]*>([^<]+)</checksum>")
            .unwrap()
            .captures(b)
            .map(|c| c[1].trim().to_string())
            .unwrap_or_default();
        return Some((url, tag_num(b, "size") as u64, sha1));
    }
    None
}

fn api_level_of(pkg_path: &str) -> i64 {
    regex::Regex::new(r"(?i)android-(\d+)")
        .unwrap()
        .captures(pkg_path)
        .and_then(|c| c[1].parse().ok())
        .unwrap_or(0)
}

fn is_real_platform(pkg_path: &str) -> bool {
    let seg = pkg_path.split(';').nth(1).unwrap_or("");
    regex::Regex::new(r"(?i)^android-\d+").unwrap().is_match(seg)
}

fn version_of(pkg_path: &str, rev_text: &str) -> String {
    if is_real_platform(pkg_path) {
        let api = api_level_of(pkg_path);
        if api > 0 {
            return api.to_string();
        }
    }
    let seg = pkg_path.split(';').nth(1).unwrap_or("");
    let re = regex::Regex::new(r"^\d+(\.\d+)*(-[0-9A-Za-z.]+)?$").unwrap();
    if re.is_match(seg) {
        return seg.to_string();
    }
    rev_text.to_string()
}

#[derive(Clone, Debug)]
struct Pkg {
    path: String,
    family: String,
    name: String,
    version: String,
    preview: bool,
    channel: i64,
    api: i64,
    size: u64,
    sha1: String,
    url: String,
}

fn parse_repo(xml: &str) -> Vec<Pkg> {
    let ch_re = regex::Regex::new(r#"<channelRef ref="channel-(\d+)""#).unwrap();
    let path_re = regex::Regex::new(r#"path="([^"]+)""#).unwrap();
    let prev_re = regex::Regex::new(r"(?i)(beta|alpha|rc\d*|canary|preview)").unwrap();
    let mut out = Vec::new();
    for chunk in xml.split("<remotePackage ").skip(1) {
        let Some(end) = chunk.find("</remotePackage>") else { continue };
        let head_end = chunk.find('>').unwrap_or(0);
        let head = &chunk[..head_end];
        let Some(pcap) = path_re.captures(head) else { continue };
        let pkg_path = pcap[1].to_string();
        let body = &chunk[..end];
        let family = pkg_path.split(';').next().unwrap_or("").to_string();
        if !families().iter().any(|(id, _, _)| *id == family) {
            continue;
        }
        if family == "platforms" && !is_real_platform(&pkg_path) {
            continue;
        }
        let (rev_text, rev_preview) = parse_revision(body);
        if rev_text.starts_with('0') {
            continue;
        }
        let Some((url, size, sha1)) = pick_archive(body) else { continue };
        let channel = ch_re.captures(body).and_then(|c| c[1].parse::<i64>().ok()).unwrap_or(0);
        let preview = channel > 0 || rev_preview || prev_re.is_match(&pkg_path);
        out.push(Pkg {
            version: version_of(&pkg_path, &rev_text),
            name: {
                let n = tag_text(body, "display-name");
                if n.is_empty() { pkg_path.clone() } else { n }
            },
            api: api_level_of(&pkg_path),
            family,
            path: pkg_path,
            preview,
            channel,
            size,
            sha1,
            url,
        });
    }
    out
}

fn cmp_ver(a: &str, b: &str) -> i32 {
    let clean = |s: &str| -> Vec<i64> {
        s.chars()
            .filter(|c| c.is_ascii_digit() || *c == '.')
            .collect::<String>()
            .split('.')
            .map(|n| n.parse().unwrap_or(0))
            .collect()
    };
    let pa = clean(a);
    let pb = clean(b);
    for i in 0..pa.len().max(pb.len()) {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return if x > y { 1 } else { -1 };
        }
    }
    0
}

fn dest_rel(pkg_path: &str) -> String {
    let parts: Vec<&str> = pkg_path.split(';').collect();
    if parts.first() == Some(&"platform-tools") || parts.first() == Some(&"emulator") {
        return parts[0].to_string();
    }
    parts.join("/")
}

fn read_pkg_revision(dir: &Path) -> String {
    let file = dir.join("source.properties");
    let Ok(txt) = std::fs::read_to_string(file) else { return String::new() };
    let re = regex::Regex::new(r"Pkg\.Revision\s*=\s*([^\r\n]+)").unwrap();
    re.captures(&txt).map(|c| c[1].trim().to_string()).unwrap_or_default()
}

fn installed_of(sdk: &str, pkg_path: &str) -> Option<(PathBuf, String)> {
    if sdk.is_empty() {
        return None;
    }
    let dir = Path::new(sdk).join(dest_rel(pkg_path));
    if !dir.is_dir() {
        return None;
    }
    let family = pkg_path.split(';').next().unwrap_or("");
    let mut version = read_pkg_revision(&dir);
    if version.is_empty() {
        version = pkg_path.split(';').last().unwrap_or("").to_string();
    }
    if family == "platforms" {
        let api = api_level_of(pkg_path);
        if api > 0 {
            version = api.to_string();
        }
    }
    Some((dir, version))
}

pub fn catalog(sdk: &str, force: bool, preview: bool) -> Result<Catalog, String> {
    let (xml, cached, stale) = repo_xml(force)?;
    let all = parse_repo(&xml);
    let mut best: std::collections::HashMap<String, Pkg> = std::collections::HashMap::new();
    for p in all {
        if p.preview && !preview {
            continue;
        }
        match best.get(&p.path) {
            Some(prev) if cmp_ver(&p.version, &prev.version) <= 0 => {}
            _ => {
                best.insert(p.path.clone(), p);
            }
        }
    }
    let order: Vec<&str> = families().into_iter().map(|(id, _, _)| id).collect();
    let mut rows: Vec<PkgRow> = best
        .into_values()
        .map(|p| {
            let ins = installed_of(sdk, &p.path);
            let mut state = "install".to_string();
            if let Some((dir, ver)) = &ins {
                if p.family == "platforms" {
                    state = "installed".into();
                } else {
                    let rev = read_pkg_revision(dir);
                    state = if !rev.is_empty() && cmp_ver(&p.version, &rev) > 0 { "update".into() } else { "installed".into() };
                }
                let _ = ver;
            }
            PkgRow {
                path: p.path.clone(),
                family: p.family.clone(),
                name: p.name.clone(),
                version: p.version.clone(),
                preview: p.preview,
                channel: p.channel,
                api: p.api,
                size: p.size,
                sha1: p.sha1.clone(),
                url: p.url.clone(),
                installed: ins.as_ref().map(|(_, v)| v.clone()).unwrap_or_default(),
                installed_dir: ins.as_ref().map(|(d, _)| d.display().to_string()).unwrap_or_default(),
                state,
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        let fa = order.iter().position(|x| *x == a.family).unwrap_or(99);
        let fb = order.iter().position(|x| *x == b.family).unwrap_or(99);
        if fa != fb {
            return fa.cmp(&fb);
        }
        if a.family == "platforms" && b.family == "platforms" {
            if a.api != b.api {
                return b.api.cmp(&a.api);
            }
            let ea = if a.path.contains("-ext") { 1 } else { 0 };
            let eb = if b.path.contains("-ext") { 1 } else { 0 };
            if ea != eb {
                return ea.cmp(&eb);
            }
        }
        cmp_ver(&b.version, &a.version).cmp(&0)
    });
    Ok(Catalog {
        sdk: sdk.to_string(),
        families: families()
            .into_iter()
            .map(|(id, label, hint)| Family { id: id.into(), label: label.into(), hint: hint.into() })
            .collect(),
        rows,
        cached,
        stale,
    })
}

fn unzip(zip: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let tar = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()))
        .join("System32")
        .join("tar.exe");
    if tar.exists() {
        let mut cmd = Command::new(tar);
        cmd.args(["-xf", &zip.display().to_string(), "-C", &dest.display().to_string()]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
        }
        if let Ok(st) = cmd.status() {
            if st.success() {
                return Ok(());
            }
        }
    }
    let ps = format!(
        "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
        zip.display(),
        dest.display()
    );
    let mut cmd = Command::new(crate::runner::powershell());
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &ps]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    match cmd.status() {
        Ok(s) if s.success() => Ok(()),
        _ => Err("解压失败".into()),
    }
}

fn place_into(tmp: &Path, dest: &Path) -> Result<(), String> {
    let entries: Vec<PathBuf> = std::fs::read_dir(tmp)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .collect();
    let _ = std::fs::remove_dir_all(dest);
    if entries.len() == 1 && entries[0].is_dir() {
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        return std::fs::rename(&entries[0], dest).map_err(|e| e.to_string());
    }
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for e in entries {
        let name = e.file_name().map(|s| s.to_os_string()).unwrap_or_default();
        std::fs::rename(&e, dest.join(name)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub path: String,
    pub version: String,
    pub dir: String,
    pub size: u64,
}

fn download_to(url: &str, file: &Path, expect: u64, abort: &Arc<AtomicBool>, pkg_path: &str, ver: &str) -> Result<(String, u64), String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(60)).build();
    let resp = agent.get(url).set("User-Agent", "ADB-Manager").call().map_err(|e| e.to_string())?;
    let total = resp.header("content-length").and_then(|s| s.parse::<u64>().ok()).unwrap_or(expect);
    let mut out = std::fs::File::create(file).map_err(|e| e.to_string())?;
    let mut reader = resp.into_reader();
    let mut hasher = sha1::Sha1::new();
    let mut buf = [0u8; 65536];
    let mut got: u64 = 0;
    let start = std::time::Instant::now();
    let mut last_emit = std::time::Instant::now();
    let mut last_data = std::time::Instant::now();
    loop {
        if abort.load(Ordering::SeqCst) {
            return Err("已取消".into());
        }
        if last_data.elapsed().as_secs() > 60 {
            return Err("网络卡住（60 秒没收到数据）".into());
        }
        if start.elapsed().as_secs() > 30 && got < 600 * 1024 {
            return Err("这个源太慢，换一个".into());
        }
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) => return Err(e.to_string()),
        };
        if n == 0 {
            break;
        }
        last_data = std::time::Instant::now();
        std::io::Write::write_all(&mut out, &buf[..n]).map_err(|e| e.to_string())?;
        hasher.update(&buf[..n]);
        got += n as u64;
        if last_emit.elapsed().as_millis() > 200 {
            last_emit = std::time::Instant::now();
            emit(json!({
                "phase": "download", "path": pkg_path, "version": ver, "got": got, "total": total,
                "pct": if total > 0 { (got * 100 / total).min(100) } else { 0 }
            }));
        }
    }
    let sum: String = hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect();
    Ok((sum, got))
}

pub fn install(pkg_path: &str, sdk: &str) -> Result<InstallResult, String> {
    {
        let mut g = job().lock().unwrap();
        if g.is_some() {
            return Err("已经有组件在装了".into());
        }
        *g = Some(Arc::new(AtomicBool::new(false)));
    }
    if sdk.is_empty() {
        *job().lock().unwrap() = None;
        return Err("还没选择 Android SDK 根目录".into());
    }
    let abort = job().lock().unwrap().clone().unwrap();
    let tmp_root = paths::temp_dir().join(format!("adbm-sdk-{}", chrono::Local::now().timestamp_millis()));
    let result = (|| -> Result<InstallResult, String> {
        emit(json!({"phase": "meta", "path": pkg_path}));
        let (xml, _, _) = repo_xml(false)?;
        let cands: Vec<Pkg> = parse_repo(&xml).into_iter().filter(|p| p.path == pkg_path).collect();
        let stable: Vec<Pkg> = cands.iter().filter(|c| !c.preview).cloned().collect();
        let mut pool = if stable.is_empty() { cands } else { stable };
        pool.sort_by(|a, b| cmp_ver(&b.version, &a.version).cmp(&0));
        let pkg = pool.into_iter().next().ok_or_else(|| format!("仓库里没有这个组件：{}", pkg_path))?;
        if pkg.url.is_empty() {
            return Err("这个组件没有 Windows 版".into());
        }
        let dest = Path::new(sdk).join(dest_rel(&pkg.path));
        std::fs::create_dir_all(&tmp_root).map_err(|e| e.to_string())?;
        let zip = tmp_root.join("pkg.zip");
        emit(json!({"phase": "download", "path": pkg_path, "version": pkg.version, "got": 0, "total": pkg.size, "pct": 0}));
        let mut last = String::new();
        let mut ok: Option<(String, u64)> = None;
        // 镜像优先（国内直连 dl.google.com 往往很慢），镜像 404 再退回直连
        for base in [MIRRORS[1], MIRRORS[0]] {
            match download_to(&format!("{}{}", base, pkg.url), &zip, pkg.size, &abort, pkg_path, &pkg.version) {
                Ok(v) => {
                    ok = Some(v);
                    break;
                }
                Err(e) => {
                    if abort.load(Ordering::SeqCst) {
                        return Err(e);
                    }
                    last = e;
                    let _ = std::fs::remove_file(&zip);
                }
            }
        }
        let Some((sum, size)) = ok else {
            return Err(if last.is_empty() { "下载失败".into() } else { last });
        };
        if !pkg.sha1.is_empty() && sum.to_lowercase() != pkg.sha1.to_lowercase() {
            return Err("校验失败（sha1 对不上，文件可能没下全，重试一次）".into());
        }
        emit(json!({"phase": "unpack", "path": pkg_path, "version": pkg.version}));
        let extracted = tmp_root.join("out");
        unzip(&zip, &extracted)?;
        emit(json!({"phase": "place", "path": pkg_path, "version": pkg.version}));
        place_into(&extracted, &dest).map_err(|e| format!("写入 {} 失败（目录可能正被占用）：{}", dest.display(), e))?;
        let data = InstallResult {
            path: pkg.path.clone(),
            version: pkg.version.clone(),
            dir: dest.display().to_string(),
            size,
        };
        emit(json!({"phase": "done", "path": data.path, "version": data.version, "dir": data.dir, "size": data.size}));
        Ok(data)
    })();
    let aborted = abort.load(Ordering::SeqCst);
    *job().lock().unwrap() = None;
    let _ = std::fs::remove_dir_all(&tmp_root);
    match &result {
        Ok(_) => {}
        Err(e) => emit(json!({"phase": if aborted { "cancel" } else { "error" }, "path": pkg_path, "error": e})),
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
