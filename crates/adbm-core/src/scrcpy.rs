//! scrcpy 管理：定位 / 版本识别 / 联网下载（SHA256 校验）/ 参数拼装 / 启动
//! 查找顺序：手动指定 → 随包 resources/scrcpy → 已下载（%APPDATA%…/scrcpy/v*）→ PATH

use crate::paths;
use crate::runner::Adb;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::Digest;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

const LATEST_API: &str = "https://api.github.com/repos/Genymobile/scrcpy/releases/latest";
const BUILTIN_MIRRORS: [&str; 3] = ["", "https://ghfast.top/", "https://gh-proxy.com/"];

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScrcpyInfo {
    pub path: String,
    pub exists: bool,
    pub source: String,
    pub version: String,
    pub server_ok: bool,
    pub dir: String,
    pub dir_adb: bool,
    pub installed: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Opts {
    pub max_size: i64,
    pub max_fps: i64,
    pub bit_rate: i64,
    pub no_audio: bool,
    pub fullscreen: bool,
    pub always_on_top: bool,
    pub record: bool,
    pub turn_screen_off: bool,
    pub use_own_adb: bool,
    pub mirror: String,
    pub client: String,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            max_size: 1024,
            max_fps: 60,
            bit_rate: 8_000_000,
            no_audio: true,
            fullscreen: false,
            always_on_top: false,
            record: false,
            turn_screen_off: false,
            use_own_adb: true,
            mirror: String::new(),
            client: "native".into(),
        }
    }
}

pub fn root_dir() -> PathBuf {
    paths::app_data_dir().join("scrcpy")
}

fn tmp_dir() -> PathBuf {
    paths::temp_dir().join("adbm-scrcpy")
}

fn exists(p: &Path) -> bool {
    !p.as_os_str().is_empty() && p.exists()
}

fn cmp_ver(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<i64> = a.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect();
    let pb: Vec<i64> = b.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

fn installed_dirs() -> Vec<(PathBuf, String)> {
    let root = root_dir();
    let Ok(rd) = std::fs::read_dir(&root) else { return Vec::new() };
    let mut out: Vec<(PathBuf, String)> = rd
        .flatten()
        .filter(|e| e.path().is_dir() && e.path().join("scrcpy.exe").exists())
        .map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let ver = name.trim_start_matches('v').to_string();
            (e.path(), ver)
        })
        .collect();
    out.sort_by(|a, b| cmp_ver(&b.1, &a.1));
    out
}

fn from_path() -> String {
    let Some(path) = std::env::var_os("PATH") else { return String::new() };
    for dir in std::env::split_paths(&path) {
        let p = dir.join("scrcpy.exe");
        if p.exists() {
            return p.display().to_string();
        }
    }
    String::new()
}

fn from_bundle() -> String {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Some(dir) = crate::bundled_dir() {
        cands.push(dir.join("scrcpy").join("scrcpy.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            cands.push(d.join("resources").join("scrcpy").join("scrcpy.exe"));
        }
    }
    cands.into_iter().find(|p| p.exists()).map(|p| p.display().to_string()).unwrap_or_default()
}

static VER_CACHE: OnceLock<Mutex<std::collections::HashMap<String, (u64, String)>>> = OnceLock::new();

pub fn version_of(exe: &str) -> String {
    let p = Path::new(exe);
    if !exists(p) {
        return String::new();
    }
    let stamp = std::fs::metadata(p)
        .map(|m| {
            use std::time::SystemTime;
            let t = m.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
            (m.len() + t as u64) as u64
        })
        .unwrap_or(0);
    let cache = VER_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Some((s, v)) = cache.lock().unwrap().get(exe) {
        if *s == stamp {
            return v.clone();
        }
    }
    let mut ver = String::new();
    let mut cmd = Command::new(exe);
    cmd.arg("--version").stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    if let Ok(child) = cmd.spawn() {
        if let Some(out) = crate::runner::wait_output(child, 6000) {
            let text = format!("{}{}", String::from_utf8_lossy(&out.0), String::from_utf8_lossy(&out.1));
            if let Ok(re) = regex::Regex::new(r"(?i)scrcpy\s+(?:v)?([0-9][\w.\-]*)") {
                if let Some(c) = re.captures(&text) {
                    ver = c[1].to_string();
                }
            }
        }
    }
    cache.lock().unwrap().insert(exe.to_string(), (stamp, ver.clone()));
    ver
}

pub fn resolve(adb: &Adb, settings: &serde_json::Map<String, Value>) -> ScrcpyInfo {
    let _ = adb;
    let manual = settings.get("scrcpyPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut exe = String::new();
    let mut source = String::new();
    if exists(Path::new(&manual)) {
        exe = manual.clone();
        source = "manual".into();
    }
    if exe.is_empty() {
        let b = from_bundle();
        if !b.is_empty() {
            exe = b;
            source = "bundled".into();
        }
    }
    if exe.is_empty() {
        if let Some((dir, _)) = installed_dirs().first() {
            exe = dir.join("scrcpy.exe").display().to_string();
            source = "downloaded".into();
        }
    }
    if exe.is_empty() {
        let p = from_path();
        if !p.is_empty() {
            exe = p;
            source = "path".into();
        }
    }
    let dir = if exe.is_empty() {
        String::new()
    } else {
        Path::new(&exe).parent().map(|p| p.display().to_string()).unwrap_or_default()
    };
    ScrcpyInfo {
        exists: !exe.is_empty(),
        version: if exe.is_empty() { String::new() } else { version_of(&exe) },
        server_ok: if exe.is_empty() { false } else { Path::new(&dir).join("scrcpy-server").exists() },
        dir_adb: if dir.is_empty() { false } else { Path::new(&dir).join("adb.exe").exists() },
        installed: installed_dirs().into_iter().map(|(_, v)| v).collect(),
        path: exe,
        source,
        dir,
    }
}

pub fn opts_from(settings: &serde_json::Map<String, Value>) -> Opts {
    let d = Opts::default();
    let get_i = |k: &str, dv: i64| settings.get(k).and_then(|v| v.as_i64()).unwrap_or(dv);
    let get_b = |k: &str, dv: bool| settings.get(k).and_then(|v| v.as_bool()).unwrap_or(dv);
    Opts {
        max_size: get_i("scrcpy_maxSize", d.max_size),
        max_fps: get_i("scrcpy_maxFps", d.max_fps),
        bit_rate: get_i("scrcpy_bitRate", d.bit_rate),
        no_audio: get_b("scrcpy_noAudio", d.no_audio),
        fullscreen: get_b("scrcpy_fullscreen", d.fullscreen),
        always_on_top: get_b("scrcpy_alwaysOnTop", d.always_on_top),
        record: get_b("scrcpy_record", d.record),
        turn_screen_off: get_b("scrcpy_turnScreenOff", d.turn_screen_off),
        use_own_adb: get_b("scrcpy_useOwnAdb", d.use_own_adb),
        mirror: settings.get("scrcpy_mirror").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        client: settings
            .get("scrcpy_client")
            .and_then(|v| v.as_str())
            .unwrap_or("native")
            .to_string(),
    }
}

pub fn record_dir() -> PathBuf {
    let dir = crate::paths::videos_dir().join("ADB手机管家-scrcpy");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn build_args(serial: &str, cfg: &Opts) -> Vec<String> {
    let mut args = vec!["-s".to_string(), serial.to_string()];
    args.push(format!("--max-size={}", cfg.max_size.clamp(480, 4096)));
    if cfg.max_fps > 0 {
        args.push(format!("--max-fps={}", cfg.max_fps.min(240)));
    }
    if cfg.bit_rate > 0 {
        args.push(format!("--video-bit-rate={}", cfg.bit_rate));
    }
    if cfg.no_audio {
        args.push("--no-audio".into());
    }
    if cfg.fullscreen {
        args.push("--fullscreen".into());
    }
    if cfg.always_on_top {
        args.push("--always-on-top".into());
    }
    if cfg.turn_screen_off {
        args.push("--turn-screen-off".into());
    }
    if cfg.record {
        let ts = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
        args.push(format!("--record={}", record_dir().join(format!("scrcpy-{}.mp4", ts)).display()));
    }
    args.push("--window-title=ADB手机管家 · scrcpy".into());
    args.push("--print-fps".into());
    args
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub pid: u32,
    pub fps: f64,
    pub w: u32,
    pub h: u32,
}

pub struct Current {
    pub pid: u32,
    pub serial: String,
    pub path: String,
    pub args: Vec<String>,
    pub child: Option<Child>,
}

static CURRENT: OnceLock<Mutex<Option<Current>>> = OnceLock::new();
static STATS: OnceLock<Mutex<Stats>> = OnceLock::new();
type StatsCb = Box<dyn Fn(Stats) + Send + Sync>;
static STATS_CB: Mutex<Option<StatsCb>> = Mutex::new(None);

fn current() -> &'static Mutex<Option<Current>> {
    CURRENT.get_or_init(|| Mutex::new(None))
}
fn stats_cell() -> &'static Mutex<Stats> {
    STATS.get_or_init(|| Mutex::new(Stats::default()))
}

pub fn set_stats_handler(f: StatsCb) {
    *STATS_CB.lock().unwrap() = Some(f);
}

pub fn stats() -> Stats {
    stats_cell().lock().unwrap().clone()
}

pub fn emit_stats(patch: Stats) {
    let merged = {
        let mut s = stats_cell().lock().unwrap();
        if patch.pid == 0 {
            *s = Stats::default();
        } else {
            if patch.fps > 0.0 {
                s.fps = patch.fps;
            }
            if patch.w > 0 && patch.h > 0 {
                s.w = patch.w;
                s.h = patch.h;
            }
            s.pid = patch.pid;
        }
        s.clone()
    };
    if let Some(cb) = STATS_CB.lock().unwrap().as_ref() {
        cb(merged);
    }
}

pub fn running() -> Option<(u32, String, String, Vec<String>)> {
    let g = current().lock().unwrap();
    g.as_ref().map(|c| (c.pid, c.serial.clone(), c.path.clone(), c.args.clone()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchResult {
    pub pid: u32,
    pub args: Vec<String>,
    pub path: String,
    pub version: String,
    pub dir_adb: bool,
}

pub fn launch(
    adb: &Adb,
    serial: &str,
    cfg: &Opts,
    settings: &serde_json::Map<String, Value>,
) -> Result<LaunchResult, String> {
    let r = resolve(adb, settings);
    if !r.exists {
        return Err("没有可用的 scrcpy，先在 scrcpy 设置里下载或指定".into());
    }
    if !r.server_ok {
        return Err("scrcpy 不完整：同目录缺 scrcpy-server，重新下载一份".into());
    }
    stop();
    let args = build_args(serial, cfg);
    let mut cmd = Command::new(&r.path);
    cmd.args(&args)
        .current_dir(if r.dir.is_empty() { PathBuf::from(".") } else { PathBuf::from(&r.dir) })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 只传系统必需变量，别把宿主的杂变量灌给 scrcpy
    cmd.env_clear();
    for k in [
        "PATH", "Path", "SystemRoot", "SYSTEMROOT", "SYSTEMDRIVE", "windir", "TEMP", "TMP", "USERPROFILE",
        "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
    ] {
        if let Ok(v) = std::env::var(k) {
            cmd.env(k, v);
        }
    }
    if cfg.use_own_adb {
        let own = adb.path().map(|p| p.display().to_string()).unwrap_or_default();
        if !own.is_empty() && Path::new(&own).exists() {
            cmd.env("ADB", own);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 scrcpy 失败：{}", e))?;
    let pid = child.id();
    let log_path = paths::temp_dir().join("adbm-scrcpy.log");
    let log: Arc<Mutex<Option<std::fs::File>>> =
        Arc::new(Mutex::new(std::fs::File::create(&log_path).ok()));

    let mut handles = Vec::new();
    if let Some(mut s) = child.stdout.take() {
        let log2 = log.clone();
        handles.push(std::thread::spawn(move || read_scrcpy_out(&mut s, pid, log2)));
    }
    if let Some(mut s) = child.stderr.take() {
        let log2 = log.clone();
        handles.push(std::thread::spawn(move || read_scrcpy_out(&mut s, pid, log2)));
    }
    emit_stats(Stats { pid, ..Default::default() });

    *current().lock().unwrap() = Some(Current {
        pid,
        serial: serial.to_string(),
        path: r.path.clone(),
        args: args.clone(),
        child: Some(child),
    });

    Ok(LaunchResult { pid, args, path: r.path, version: r.version, dir_adb: r.dir_adb })
}

fn read_scrcpy_out(reader: &mut impl Read, pid: u32, log: Arc<Mutex<Option<std::fs::File>>>) {
    use std::io::Write;
    let mut buf = [0u8; 4096];
    let mut tail = String::new();
    let fps_re = regex::Regex::new(r"(?i)([\d.]+)\s+fps").unwrap();
    let tex_re = regex::Regex::new(r"Texture[^:]*:\s*(\d+)x(\d+)").unwrap();
    while let Ok(n) = reader.read(&mut buf) {
        if n == 0 {
            break;
        }
        if let Some(f) = log.lock().unwrap().as_mut() {
            let _ = f.write_all(&buf[..n]);
        }
        tail.push_str(&String::from_utf8_lossy(&buf[..n]));
        let mut fps: f64 = -1.0;
        let mut wh: Option<(u32, u32)> = None;
        let mut lines: Vec<String> = tail.split('\n').map(|s| s.to_string()).collect();
        let rest = lines.pop().unwrap_or_default();
        for line in &lines {
            if let Some(c) = fps_re.captures(line) {
                fps = c[1].parse().unwrap_or(0.0);
            }
            if let Some(c) = tex_re.captures(line) {
                wh = Some((c[1].parse().unwrap_or(0), c[2].parse().unwrap_or(0)));
            }
        }
        tail = if rest.len() > 4096 { rest[rest.len() - 4096..].to_string() } else { rest };
        if fps >= 0.0 || wh.is_some() {
            let mut patch = Stats { pid, ..Default::default() };
            patch.fps = if fps >= 0.0 { fps } else { 0.0 };
            if let Some((w, h)) = wh {
                patch.w = w;
                patch.h = h;
            }
            emit_stats(patch);
        }
    }
}

pub fn stop() -> bool {
    let mut g = current().lock().unwrap();
    let Some(cur) = g.as_mut() else { return false };
    let pid = cur.pid;
    if let Some(child) = cur.child.as_mut() {
        let _ = child.kill();
    }
    #[cfg(windows)]
    {
        // scrcpy 有原生窗口，kill 之后还要按 pid 收掉残留
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags_no_window()
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    *g = None;
    emit_stats(Stats::default());
    true
}

trait NoWindow {
    fn creation_flags_no_window(&mut self) -> &mut Self;
}
impl NoWindow for Command {
    fn creation_flags_no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(crate::runner::CREATE_NO_WINDOW);
        }
        self
    }
}

// ---------------------------------------------------------------- 下载

static JOB: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();
type ProgressCb = Box<dyn Fn(Value) + Send + Sync>;
static PROGRESS: Mutex<Option<ProgressCb>> = Mutex::new(None);

fn job() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    JOB.get_or_init(|| Mutex::new(None))
}

pub fn set_progress(f: ProgressCb) {
    *PROGRESS.lock().unwrap() = Some(f);
}

fn emit(v: Value) {
    if let Some(cb) = PROGRESS.lock().unwrap().as_ref() {
        cb(v);
    }
}

fn proxy(raw: &str, mirror: &str) -> String {
    let m = mirror.trim();
    if m.is_empty() {
        raw.to_string()
    } else {
        format!("{}/{}", m.trim_end_matches('/'), raw)
    }
}

fn mirror_chain(settings: &serde_json::Map<String, Value>) -> Vec<String> {
    let want = settings.get("scrcpy_mirror").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mut list = Vec::new();
    if !want.is_empty() {
        list.push(want);
    }
    for m in BUILTIN_MIRRORS {
        if !list.iter().any(|x| x == m) {
            list.push(m.to_string());
        }
    }
    list
}

fn http_get(url: &str, accept_json: bool, timeout_s: u64) -> Result<(Vec<u8>, Option<u64>), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(timeout_s))
        .build();
    let mut req = agent.get(url).set("User-Agent", "ADB-Manager");
    if accept_json {
        req = req.set("Accept", "application/vnd.github+json");
    }
    match req.call() {
        Ok(resp) => {
            let len = resp.header("content-length").and_then(|s| s.parse::<u64>().ok());
            let mut buf = Vec::new();
            resp.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
            Ok((buf, len))
        }
        Err(e) => Err(e.to_string()),
    }
}

fn fetch_with_mirror(
    raw_url: &str,
    settings: &serde_json::Map<String, Value>,
    accept_json: bool,
) -> Result<(Vec<u8>, String), String> {
    let mut last = String::new();
    for m in mirror_chain(settings) {
        let url = proxy(raw_url, &m);
        match http_get(&url, accept_json, 30) {
            Ok((buf, _)) => return Ok((buf, m)),
            Err(e) => last = e,
        }
    }
    Err(format!("连不上 GitHub（已试过直连和内置加速）：{}", last))
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub mirror: String,
    pub asset: ReleaseAsset,
    pub sums_url: String,
}

fn latest_release(settings: &serde_json::Map<String, Value>) -> Result<Release, String> {
    emit(json!({"phase": "meta"}));
    let (buf, mirror) = fetch_with_mirror(LATEST_API, settings, true)?;
    let j: Value = serde_json::from_slice(&buf).map_err(|e| format!("解析 GitHub 返回失败：{}", e))?;
    let ver = j.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim_start_matches('v').to_string();
    if ver.is_empty() {
        return Err("没解析到版本号".into());
    }
    let arch = if cfg!(target_arch = "aarch64") {
        "winarm64"
    } else if cfg!(target_arch = "x86") {
        "win32"
    } else {
        "win64"
    };
    let assets = j.get("assets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let prefix = format!("scrcpy-{}-v", arch);
    let asset = assets
        .iter()
        .find(|a| {
            let n = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            n.starts_with(&prefix) && n.ends_with(".zip")
        })
        .ok_or_else(|| format!("这个版本没有 {} 的 Windows 包", arch))?;
    let sums = assets.iter().find(|a| a.get("name").and_then(|v| v.as_str()) == Some("SHA256SUMS.txt"));
    Ok(Release {
        version: ver,
        mirror,
        asset: ReleaseAsset {
            name: asset.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            url: asset.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            size: asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
        },
        sums_url: sums
            .and_then(|s| s.get("browser_download_url").and_then(|v| v.as_str()).map(|s| s.to_string()))
            .unwrap_or_default(),
    })
}

fn sha256_file(path: &Path) -> String {
    let mut hasher = sha2::Sha256::new();
    if let Ok(mut f) = std::fs::File::open(path) {
        let mut buf = [0u8; 65536];
        while let Ok(n) = f.read(&mut buf) {
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    }
    hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

fn download_file(
    url: &str,
    dest: &Path,
    expect_size: u64,
    settings: &serde_json::Map<String, Value>,
    abort: &Arc<AtomicBool>,
) -> Result<u64, String> {
    let mut last = String::new();
    for m in mirror_chain(settings) {
        let u = proxy(url, &m);
        let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(60)).build();
        match agent.get(&u).set("User-Agent", "ADB-Manager").call() {
            Ok(resp) => {
                let total = resp.header("content-length").and_then(|s| s.parse::<u64>().ok()).unwrap_or(expect_size);
                let mut out = std::fs::File::create(dest).map_err(|e| e.to_string())?;
                let mut reader = resp.into_reader();
                let mut buf = [0u8; 65536];
                let mut got: u64 = 0;
                let mut last_at = std::time::Instant::now();
                loop {
                    if abort.load(Ordering::SeqCst) {
                        return Err("已取消".into());
                    }
                    let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    std::io::Write::write_all(&mut out, &buf[..n]).map_err(|e| e.to_string())?;
                    got += n as u64;
                    if last_at.elapsed().as_millis() > 200 {
                        last_at = std::time::Instant::now();
                        emit(json!({"phase": "download", "got": got, "total": total, "pct": if total > 0 { got * 100 / total } else { 0 }}));
                    }
                }
                return Ok(got);
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(format!("下载失败：{}", last))
}

fn extract_zip(zip: &Path, dest: &Path) -> Result<(), String> {
    let mut tar = Command::new("tar");
    tar.args(["-xf", &zip.display().to_string(), "-C", &dest.display().to_string()]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        tar.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    if let Ok(st) = tar.status() {
        if st.success() {
            return Ok(());
        }
    }
    let ps = Command::new(crate::runner::powershell())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!(
                "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
                zip.display(),
                dest.display()
            ),
        ])
        .creation_flags_no_window()
        .status();
    match ps {
        Ok(s) if s.success() => Ok(()),
        _ => Err("解压失败：系统 tar 与 PowerShell 都没成功".into()),
    }
}

fn rmrf(p: &Path) {
    let _ = std::fs::remove_dir_all(p);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub version: String,
    pub dir: String,
    pub sum_ok: String,
    pub size: u64,
}

pub fn download(settings: &serde_json::Map<String, Value>) -> Result<DownloadResult, String> {
    {
        let mut g = job().lock().unwrap();
        if g.is_some() {
            return Err("已经在下载了".into());
        }
        *g = Some(Arc::new(AtomicBool::new(false)));
    }
    let abort = job().lock().unwrap().clone().unwrap();
    let tmp = tmp_dir();
    let result = (|| -> Result<DownloadResult, String> {
        rmrf(&tmp);
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let rel = latest_release(settings)?;
        emit(json!({"phase": "download", "got": 0, "total": rel.asset.size, "pct": 0, "version": rel.version}));
        let zip = tmp.join(&rel.asset.name);
        download_file(&rel.asset.url, &zip, rel.asset.size, settings, &abort)?;
        if abort.load(Ordering::SeqCst) {
            return Err("已取消".into());
        }
        emit(json!({"phase": "verify", "version": rel.version}));
        let want = if rel.sums_url.is_empty() {
            String::new()
        } else {
            fetch_with_mirror(&rel.sums_url, settings, false)
                .ok()
                .and_then(|(buf, _)| {
                    let text = String::from_utf8_lossy(&buf).to_string();
                    text.lines()
                        .find(|l| l.trim().ends_with(&rel.asset.name))
                        .and_then(|l| l.trim().split_whitespace().next().map(|s| s.to_lowercase()))
                })
                .unwrap_or_default()
        };
        let mut sum_ok = "skip".to_string();
        if !want.is_empty() {
            let got = sha256_file(&zip);
            if got != want {
                return Err("校验失败：下载的文件和官方 SHA256 不一致".into());
            }
            sum_ok = "ok".into();
        }
        emit(json!({"phase": "extract", "version": rel.version}));
        let out = tmp.join("out");
        std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
        extract_zip(&zip, &out)?;
        let inner = std::fs::read_dir(&out)
            .map_err(|e| e.to_string())?
            .flatten()
            .map(|e| e.path())
            .find(|p| p.join("scrcpy.exe").exists())
            .ok_or_else(|| "解压后没找到 scrcpy.exe".to_string())?;
        if !inner.join("scrcpy-server").exists() {
            return Err("解压后缺 scrcpy-server".into());
        }
        let dest = root_dir().join(format!("v{}", rel.version));
        rmrf(&dest);
        std::fs::create_dir_all(root_dir()).map_err(|e| e.to_string())?;
        std::fs::rename(&inner, &dest).map_err(|e| format!("移动到安装目录失败：{}", e))?;
        for (dir, _) in installed_dirs() {
            if dir != dest {
                rmrf(&dir);
            }
        }
        emit(json!({"phase": "done", "version": rel.version, "sumOk": sum_ok}));
        Ok(DownloadResult { version: rel.version.clone(), dir: dest.display().to_string(), sum_ok, size: rel.asset.size })
    })();
    *job().lock().unwrap() = None;
    rmrf(&tmp);
    match &result {
        Ok(_) => {}
        Err(e) => emit(json!({"phase": "error", "error": e})),
    }
    result
}

pub fn cancel() -> bool {
    if let Some(a) = job().lock().unwrap().as_ref() {
        a.store(true, Ordering::SeqCst);
        emit(json!({"phase": "cancel"}));
        true
    } else {
        false
    }
}

pub fn remove_downloaded(adb: &Adb, settings: &serde_json::Map<String, Value>) -> ScrcpyInfo {
    for (dir, _) in installed_dirs() {
        rmrf(&dir);
    }
    resolve(adb, settings)
}
