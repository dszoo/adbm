//! 模拟器（AVD）管理：读本地 AVD 配置 + 调 SDK 里的 emulator.exe + 通过 adb 停掉。
//! 不依赖 Android Studio，也不扫描系统镜像之外的东西。

use crate::paths;
use crate::runner::{Adb, RunOpts};
use crate::store::Store;
use crate::toolchain;
use serde::{Serialize, Deserialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn is_dir(p: &Path) -> bool {
    p.is_dir()
}

fn looks_like_sdk(dir: &Path) -> bool {
    is_dir(dir) && (dir.join("emulator").join("emulator.exe").exists() || dir.join("platform-tools").join("adb.exe").exists())
}

fn avd_home() -> PathBuf {
    if let Ok(v) = std::env::var("ANDROID_AVD_HOME") {
        return PathBuf::from(v);
    }
    if let Ok(v) = std::env::var("ANDROID_USER_HOME") {
        return PathBuf::from(v).join("avd");
    }
    if let Ok(v) = std::env::var("ANDROID_SDK_HOME") {
        return PathBuf::from(v).join(".android").join("avd");
    }
    paths::home_dir().join(".android").join("avd")
}

pub fn sdk_path(store: &Store) -> String {
    let saved = store.setting("sdkPath").as_str().unwrap_or("").to_string();
    if !saved.is_empty() && is_dir(Path::new(&saved)) {
        return saved;
    }
    for c in toolchain::sdk_roots().into_iter().chain(
        crate::bundled_dir()
            .map(|d| vec![d.join("sdk")])
            .unwrap_or_default(),
    ) {
        if looks_like_sdk(&c) {
            return c.display().to_string();
        }
    }
    String::new()
}

fn emulator_exe(store: &Store) -> String {
    let sdk = sdk_path(store);
    if sdk.is_empty() {
        return String::new();
    }
    let p = Path::new(&sdk).join("emulator").join("emulator.exe");
    if p.is_file() { p.display().to_string() } else { String::new() }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmuInfo {
    pub sdk_path: String,
    pub sdk_ok: bool,
    pub emulator_path: String,
    pub emulator_exists: bool,
    pub avd_home: String,
    pub avd_home_exists: bool,
}

pub fn info(store: &Store) -> EmuInfo {
    let sdk = sdk_path(store);
    let exe = emulator_exe(store);
    let home = avd_home();
    EmuInfo {
        sdk_ok: !sdk.is_empty(),
        emulator_exists: !exe.is_empty(),
        avd_home_exists: is_dir(&home),
        sdk_path: sdk,
        emulator_path: exe,
        avd_home: home.display().to_string(),
    }
}

pub fn set_sdk_path(store: &Store, p: &str) -> Result<EmuInfo, String> {
    let dir = if p.is_empty() { PathBuf::new() } else { PathBuf::from(p) };
    if !dir.as_os_str().is_empty() && !looks_like_sdk(&dir) {
        let empty = is_dir(&dir) && std::fs::read_dir(&dir).map(|mut r| r.next().is_none()).unwrap_or(false);
        if !empty {
            return Err("这个目录看不到 emulator 或 platform-tools，不像 Android SDK 根目录".into());
        }
    }
    store.set_setting("sdkPath", json!(dir.display().to_string()));
    Ok(info(store))
}

fn parse_ini(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let s = line.trim();
        if s.is_empty() || s.starts_with('#') || s.starts_with(';') {
            continue;
        }
        if let Some(i) = s.find('=') {
            if i == 0 {
                continue;
            }
            out.insert(s[..i].trim().to_string(), s[i + 1..].trim().to_string());
        }
    }
    out
}

fn parse_image(img: &str) -> (String, String) {
    let norm = img.replace('/', "\\");
    let parts: Vec<&str> = norm.split('\\').filter(|s| !s.is_empty()).collect();
    let re_api = regex::Regex::new(r"(?i)^android-\d+[a-z]?$").unwrap();
    let api = parts
        .iter()
        .find(|p| re_api.is_match(p))
        .map(|p| p.trim_start_matches("android-").trim_start_matches("Android-").to_string())
        .unwrap_or_default();
    let idx = parts.iter().position(|p| p.to_lowercase().starts_with("android-")).unwrap_or(usize::MAX);
    let variant = if idx != usize::MAX { parts.get(idx + 1).copied().unwrap_or("").to_string() } else { String::new() };
    (api, variant)
}

fn safe_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    let ok = regex::Regex::new(r"^[\w.\- ]+$").unwrap().is_match(n);
    if !ok {
        return Err(format!("AVD 名称不合法：{}", n));
    }
    Ok(n.to_string())
}

fn last_boot_at(dir: &Path) -> String {
    let cands = [
        "hardware-qemu.ini",
        "emulator-user.ini",
        "userdata-qemu.img",
        "snapshots/default_boot/snapshot.pb",
        "snapshots/default_boot/ram.img",
    ];
    let mut best: Option<std::time::SystemTime> = None;
    for rel in cands {
        if let Ok(m) = std::fs::metadata(dir.join(rel)) {
            if m.is_file() {
                if let Ok(t) = m.modified() {
                    if best.map(|b| t > b).unwrap_or(true) {
                        best = Some(t);
                    }
                }
            }
        }
    }
    best.map(|t| chrono::DateTime::<chrono::Local>::from(t).to_rfc3339()).unwrap_or_default()
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Avd {
    pub name: String,
    pub display: String,
    pub dir: String,
    pub ini_path: String,
    pub conf_path: String,
    pub target: String,
    pub api: String,
    pub variant: String,
    pub abi: String,
    pub width: i64,
    pub height: i64,
    pub density: i64,
    pub ram: i64,
    pub cpu_cores: i64,
    pub device_name: String,
    pub manufacturer: String,
    pub play_store: bool,
    pub disk: String,
    pub gpu: String,
    pub last_boot: String,
    pub snapshot_fast: bool,
    pub snapshot_cold: bool,
    #[serde(default)]
    pub serial: String,
    #[serde(default)]
    pub running: bool,
}

fn read_avd(name: &str) -> Result<Avd, String> {
    let home = avd_home();
    let ini_path = home.join(format!("{}.ini", name));
    if !ini_path.is_file() {
        return Err(format!("找不到 AVD 配置：{}", ini_path.display()));
    }
    let ini = parse_ini(&std::fs::read_to_string(&ini_path).unwrap_or_default());
    let dir = ini
        .get("path")
        .cloned()
        .unwrap_or_else(|| home.join(format!("{}.avd", name)).display().to_string());
    let conf_path = Path::new(&dir).join("config.ini");
    let conf = if conf_path.is_file() {
        parse_ini(&std::fs::read_to_string(&conf_path).unwrap_or_default())
    } else {
        HashMap::new()
    };
    let (api, variant) = parse_image(conf.get("image.sysdir.1").map(|s| s.as_str()).unwrap_or(""));
    let target = ini.get("target").cloned().unwrap_or_default();
    let api = if !api.is_empty() {
        api
    } else {
        regex::Regex::new(r"(\d+)").unwrap().captures(&target).map(|c| c[1].to_string()).unwrap_or_default()
    };
    let num = |k: &str| conf.get(k).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
    Ok(Avd {
        name: name.to_string(),
        display: conf.get("avd.ini.displayname").cloned().unwrap_or_else(|| name.to_string()),
        dir: dir.clone(),
        ini_path: ini_path.display().to_string(),
        conf_path: if conf_path.is_file() { conf_path.display().to_string() } else { String::new() },
        target,
        api,
        variant,
        abi: conf.get("abi.type").or_else(|| conf.get("hw.cpu.arch")).cloned().unwrap_or_default(),
        width: num("hw.lcd.width"),
        height: num("hw.lcd.height"),
        density: num("hw.lcd.density"),
        ram: num("hw.ramSize"),
        cpu_cores: num("hw.cpu.ncore"),
        device_name: conf.get("hw.device.name").cloned().unwrap_or_default(),
        manufacturer: conf.get("hw.device.manufacturer").cloned().unwrap_or_default(),
        play_store: conf.get("PlayStore.enabled").map(|v| v == "true").unwrap_or(false),
        disk: conf.get("disk.dataPartition.size").cloned().unwrap_or_default(),
        gpu: conf.get("hw.gpu.mode").cloned().unwrap_or_default(),
        last_boot: last_boot_at(Path::new(&dir)),
        snapshot_fast: conf.get("fastboot.forceFastBoot").map(|v| v == "yes").unwrap_or(false),
        snapshot_cold: conf.get("fastboot.forceColdBoot").map(|v| v == "yes").unwrap_or(false),
        serial: String::new(),
        running: false,
    })
}

/// serial → AVD 名，靠 `adb -s <serial> emu avd name`
pub fn running_map(adb: &Adb) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let devices = crate::adb::devices::list_devices(adb);
    for d in devices.devices {
        if !regex::Regex::new(r"^emulator-\d+$").unwrap().is_match(&d.serial) || d.state != "device" {
            continue;
        }
        let r = adb.run(
            &vec!["-s".to_string(), d.serial.clone(), "emu".to_string(), "avd".to_string(), "name".to_string()],
            RunOpts::t(6000).quiet(),
        );
        let name = r
            .stdout
            .lines()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("OK") && !s.to_lowercase().starts_with("error"))
            .next()
            .unwrap_or_default();
        if !name.is_empty() {
            map.insert(name, d.serial);
        }
    }
    map
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvdList {
    pub sdk_path: String,
    pub sdk_ok: bool,
    pub emulator_path: String,
    pub emulator_exists: bool,
    pub avd_home: String,
    pub avd_home_exists: bool,
    pub avds: Vec<Avd>,
}

pub fn list(adb: &Adb, store: &Store) -> AvdList {
    let home = avd_home();
    let mut avds = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&home) {
        for e in rd.flatten() {
            let f = e.file_name().to_string_lossy().to_string();
            if !f.to_lowercase().ends_with(".ini") {
                continue;
            }
            let name = f.trim_end_matches(".ini").trim_end_matches(".INI").to_string();
            if let Ok(mut a) = read_avd(&name) {
                avds.push(a);
            }
        }
    }
    let running = running_map(adb);
    for a in avds.iter_mut() {
        a.serial = running.get(&a.name).cloned().unwrap_or_default();
        a.running = !a.serial.is_empty();
    }
    avds.sort_by(|a, b| {
        if a.running != b.running {
            return if a.running { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.display.cmp(&b.display)
    });
    let i = info(store);
    AvdList {
        sdk_path: i.sdk_path,
        sdk_ok: i.sdk_ok,
        emulator_path: i.emulator_path,
        emulator_exists: i.emulator_exists,
        avd_home: i.avd_home,
        avd_home_exists: i.avd_home_exists,
        avds,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvdDetail {
    #[serde(flatten)]
    pub avd: Avd,
    pub conf: Map<String, Value>,
}

pub fn detail(adb: &Adb, name: &str) -> Result<AvdDetail, String> {
    let avd = read_avd(&safe_name(name)?)?;
    let conf = if avd.conf_path.is_empty() {
        HashMap::new()
    } else {
        parse_ini(&std::fs::read_to_string(&avd.conf_path).unwrap_or_default())
    };
    let map = running_map(adb);
    let serial = map.get(&avd.name).cloned().unwrap_or_default();
    let mut out = avd;
    out.running = !serial.is_empty();
    out.serial = serial;
    Ok(AvdDetail {
        avd: out,
        conf: conf.into_iter().map(|(k, v)| (k, Value::String(v))).collect(),
    })
}

/// 隐藏窗口拉起控制台程序：vbs(SW_HIDE) → PowerShell -WindowStyle Hidden → 直接 spawn
fn hidden_launch(exe: &str, args: &[String], cwd: &str, sdk: &str) -> (u32, String) {
    let quote = |s: &str| {
        if s.contains(' ') || s.contains('"') {
            format!("\"{}\"", s.replace('"', "\\\""))
        } else {
            s.to_string()
        }
    };
    let cmd_line = std::iter::once(exe.to_string()).chain(args.iter().cloned()).map(|s| quote(&s)).collect::<Vec<_>>().join(" ");
    let sys32 = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32");
    let cscript = sys32.join("cscript.exe");
    let env_set = |cmd: &mut Command| {
        cmd.env("ANDROID_SDK_ROOT", sdk);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
        }
    };
    if cscript.is_file() {
        let vbs = paths::temp_dir().join("adbm-emu-launch.vbs");
        let body = format!(
            "Set sh = CreateObject(\"WScript.Shell\")\r\nsh.CurrentDirectory = \"{}\"\r\nsh.Run \"{}\", 0, False\r\n",
            cwd.replace('"', "\"\""),
            cmd_line.replace('"', "\"\"")
        );
        // UTF-16LE + BOM，SDK 路径里有中文也不乱码
        let mut bytes = vec![0xff, 0xfe];
        for u in body.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        if std::fs::write(&vbs, bytes).is_ok() {
            let mut cmd = Command::new(&cscript);
            cmd.args(["//nologo", "//B", &vbs.display().to_string()]).stdout(Stdio::null()).stderr(Stdio::null());
            env_set(&mut cmd);
            if let Ok(c) = cmd.spawn() {
                return (c.id(), "wscript".into());
            }
        }
    }
    let ps = sys32.join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    if ps.is_file() {
        let list = args
            .iter()
            .map(|a| format!("'{}'", a.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(",");
        let script = format!(
            "Start-Process -FilePath '{}' -ArgumentList {} -WorkingDirectory '{}' -WindowStyle Hidden",
            exe.replace('\'', "''"),
            list,
            cwd.replace('\'', "''")
        );
        let mut cmd = Command::new(&ps);
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        env_set(&mut cmd);
        if let Ok(c) = cmd.spawn() {
            return (c.id(), "powershell".into());
        }
    }
    let mut cmd = Command::new(exe);
    cmd.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    env_set(&mut cmd);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::DETACHED_PROCESS);
    }
    match cmd.spawn() {
        Ok(c) => (c.id(), "spawn".into()),
        Err(_) => (0, "failed".into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOut {
    pub name: String,
    pub pid: u32,
    pub launcher: String,
    pub args: Vec<String>,
    pub headless: bool,
    pub cold: bool,
    pub wipe: bool,
}

pub fn start(store: &Store, name: &str, headless: bool, cold: bool, wipe: bool) -> Result<StartOut, String> {
    let avd = safe_name(name)?;
    let exe = emulator_exe(store);
    if exe.is_empty() {
        return Err("没找到 emulator.exe，先选择 Android SDK 根目录".into());
    }
    let mut args = vec!["-avd".to_string(), avd.clone()];
    if cold {
        args.push("-no-snapshot-load".into());
    }
    if wipe {
        args.push("-wipe-data".into());
    }
    if headless {
        args.push("-no-window".into());
    }
    let sdk = sdk_path(store);
    let cwd = Path::new(&exe).parent().map(|p| p.display().to_string()).unwrap_or_default();
    let (pid, launcher) = hidden_launch(&exe, &args, &cwd, &sdk);
    Ok(StartOut { name: avd, pid, launcher, args, headless, cold, wipe })
}

#[derive(Serialize)]
pub struct StopOut {
    pub name: String,
    pub serial: String,
}

pub fn stop(adb: &Adb, name: &str) -> Result<StopOut, String> {
    let avd = safe_name(name)?;
    let map = running_map(adb);
    let serial = map.get(&avd).cloned().ok_or_else(|| format!("{} 当前没在运行", avd))?;
    let r = adb.run(
        &vec!["-s".to_string(), serial.clone(), "emu".to_string(), "kill".to_string()],
        RunOpts::t(15_000),
    );
    if !r.ok {
        let msg = format!("{}{}", r.stderr, r.stdout).trim().to_string();
        return Err(if msg.is_empty() { "停止失败".into() } else { msg });
    }
    Ok(StopOut { name: avd, serial })
}

pub fn remove(adb: &Adb, name: &str) -> Result<Value, String> {
    let avd = safe_name(name)?;
    let a = read_avd(&avd)?;
    let map = running_map(adb);
    if map.contains_key(&avd) {
        return Err(format!("{} 正在运行，先停止再删除", avd));
    }
    let home = std::fs::canonicalize(avd_home()).unwrap_or_else(|_| avd_home());
    let dir = std::fs::canonicalize(&a.dir).unwrap_or_else(|_| PathBuf::from(&a.dir));
    if !dir.starts_with(&home) {
        return Err("AVD 目录不在 .android\\avd 下，为安全起见不删除".into());
    }
    std::fs::remove_dir_all(&dir).map_err(|e| format!("删除目录失败：{}", e))?;
    let _ = std::fs::remove_file(&a.ini_path);
    Ok(json!({"name": avd, "dir": a.dir}))
}

// ---------------------------------------------------------------- 硬件调整

const SIZES: [(&str, i64, i64, i64); 6] = [
    ("mem", 256, 16384, 2048),
    ("heap", 16, 2048, 256),
    ("cores", 1, 16, 4),
    ("width", 200, 4320, 1080),
    ("height", 200, 4320, 2400),
    ("density", 120, 640, 420),
];

const GPU_MODES: [&str; 6] = ["auto", "host", "software", "swiftshader_indirect", "angle_indirect", "off"];

fn num_in(v: &Value, idx: usize, key: &str) -> Result<String, String> {
    let (_, min, max, _) = SIZES[idx];
    let n = v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(f64::NAN);
    if !n.is_finite() || n < min as f64 || n > max as f64 {
        return Err(format!("{} 需要在 {}–{} 之间", key, min, max));
    }
    Ok(format!("{}", n.round() as i64))
}

fn normalize_patch(patch: &Map<String, Value>) -> Result<Vec<(String, String)>, String> {
    let mut out: Vec<(String, String)> = Vec::new();
    let has = |k: &str| patch.get(k).map(|v| !v.is_null() && !v.to_string().trim_matches('"').trim().is_empty()).unwrap_or(false);
    let pairs = [
        ("hw.ramSize", 0usize, "内存（MB）"),
        ("vm.heapSize", 1, "应用堆上限（MB）"),
        ("hw.cpu.ncore", 2, "CPU 核数"),
        ("hw.lcd.width", 3, "屏幕宽"),
        ("hw.lcd.height", 4, "屏幕高"),
        ("hw.lcd.density", 5, "DPI"),
    ];
    for (k, idx, label) in pairs {
        if has(k) {
            out.push((k.to_string(), num_in(&patch[k], idx, label)?));
        }
    }
    if has("disk.dataPartition.size") {
        let raw = patch["disk.dataPartition.size"].to_string().trim_matches('"').to_uppercase();
        let re = regex::Regex::new(r"^(\d+(?:\.\d+)?)\s*([MG])$").unwrap();
        let Some(c) = re.captures(&raw) else {
            return Err("数据分区要写成 4096M 或 6G 这种形式".into());
        };
        let base: f64 = c[1].parse().unwrap_or(0.0);
        let mb = if &c[2] == "G" { base * 1024.0 } else { base };
        if !(512.0..=65536.0).contains(&mb) {
            return Err("数据分区要在 512M–64G 之间".into());
        }
        out.push(("disk.dataPartition.size".into(), format!("{}M", mb.round() as i64)));
    }
    if has("hw.gpu.mode") {
        let v = patch["hw.gpu.mode"].to_string().trim_matches('"').to_lowercase();
        if !GPU_MODES.contains(&v.as_str()) {
            return Err(format!("GPU 模式只能是 {}", GPU_MODES.join(" / ")));
        }
        out.push(("hw.gpu.mode".into(), v));
    }
    if has("hw.keyboard") {
        let v = patch["hw.keyboard"].to_string();
        out.push(("hw.keyboard".into(), if v == "false" || v.trim_matches('"') == "no" { "no" } else { "yes" }.into()));
    }
    if out.is_empty() {
        return Err("没有要修改的项".into());
    }
    Ok(out)
}

fn patch_ini(text: &str, patch: &[(String, String)]) -> String {
    let src = text.replace("\r\n", "\n");
    let mut done: HashMap<String, bool> = HashMap::new();
    let mut out: Vec<String> = Vec::new();
    for line in src.split('\n') {
        let s = line.trim();
        let mut keep = line.to_string();
        if !s.is_empty() && !s.starts_with('#') && !s.starts_with(';') {
            if let Some(i) = s.find('=') {
                if i > 0 {
                    let k = s[..i].trim();
                    if let Some((_, v)) = patch.iter().find(|(pk, _)| pk == k) {
                        done.insert(k.to_string(), true);
                        keep = format!("{}={}", k, v);
                    }
                }
            }
        }
        out.push(keep);
    }
    for (k, v) in patch {
        if !done.contains_key(k) {
            out.push(format!("{}={}", k, v));
        }
    }
    let mut body = out.join("\n");
    if !body.ends_with('\n') {
        body.push('\n');
    }
    body
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConfig {
    pub name: String,
    pub changed: Map<String, Value>,
    pub conf_path: String,
    pub backup: String,
}

pub fn save_config(adb: &Adb, name: &str, patch: &Map<String, Value>) -> Result<SaveConfig, String> {
    let avd = safe_name(name)?;
    let a = read_avd(&avd)?;
    if a.conf_path.is_empty() {
        return Err("这个 AVD 没有 config.ini，没法改硬件配置".into());
    }
    if running_map(adb).contains_key(&avd) {
        return Err(format!("{} 正在运行，先停止再改硬件配置", avd));
    }
    let clean = normalize_patch(patch)?;
    let old = std::fs::read_to_string(&a.conf_path).unwrap_or_default();
    let backup = format!("{}.adbm.bak", a.conf_path);
    let _ = std::fs::write(&backup, &old);
    std::fs::write(&a.conf_path, patch_ini(&old, &clean)).map_err(|e| format!("写 config.ini 失败：{}", e))?;
    let changed: Map<String, Value> = clean.into_iter().map(|(k, v)| (k, Value::String(v))).collect();
    Ok(SaveConfig { name: avd, changed, conf_path: a.conf_path.clone(), backup })
}

// ---------------------------------------------------------------- 设备定义 / 系统镜像 / 新建

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DeviceProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub form: String,
    #[serde(default)]
    pub w: i64,
    #[serde(default)]
    pub h: i64,
    #[serde(default)]
    pub dpi: i64,
    #[serde(default)]
    pub oem: String,
}

static PROFILES: std::sync::OnceLock<Vec<DeviceProfile>> = std::sync::OnceLock::new();

pub fn devices() -> Vec<DeviceProfile> {
    PROFILES
        .get_or_init(|| {
            let Some(dir) = crate::bundled_dir() else { return Vec::new() };
            let file = dir.join("device-profiles.json");
            let Ok(text) = std::fs::read_to_string(file) else { return Vec::new() };
            let Ok(j) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
            j.get("rows")
                .and_then(|r| r.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| serde_json::from_value::<DeviceProfile>(v.clone()).ok())
                        .filter(|d| ["phone", "tablet", "tv"].contains(&d.form.as_str()))
                        .collect()
                })
                .unwrap_or_default()
        })
        .clone()
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SysImage {
    pub pkg: String,
    pub api: String,
    pub tag: String,
    pub abi: String,
    pub dir: String,
    pub display: String,
    pub play: bool,
}

pub fn system_images(store: &Store) -> Vec<SysImage> {
    let sdk = sdk_path(store);
    if sdk.is_empty() {
        return Vec::new();
    }
    let root = Path::new(&sdk).join("system-images");
    let mut out = Vec::new();
    let Ok(apis) = std::fs::read_dir(&root) else { return out };
    for api in apis.flatten() {
        if !api.path().is_dir() {
            continue;
        }
        let api_name = api.file_name().to_string_lossy().to_string();
        let Ok(tags) = std::fs::read_dir(api.path()) else { continue };
        for tag in tags.flatten() {
            if !tag.path().is_dir() {
                continue;
            }
            let tag_name = tag.file_name().to_string_lossy().to_string();
            let Ok(abis) = std::fs::read_dir(tag.path()) else { continue };
            for abi in abis.flatten() {
                if !abi.path().is_dir() {
                    continue;
                }
                let abi_name = abi.file_name().to_string_lossy().to_string();
                if !regex::Regex::new(r"^x86(_64)?$").unwrap().is_match(&abi_name) {
                    continue;
                }
                let dir = abi.path();
                if !dir.join("system.img").is_file() && !dir.join("package.xml").is_file() {
                    continue;
                }
                let play = tag_name.to_lowercase().contains("playstore");
                out.push(SysImage {
                    pkg: format!("system-images;{};{};{}", api_name, tag_name, abi_name),
                    display: format!("{} · {} · {}", api_name.replace("android-", "Android "), tag_name, abi_name),
                    play,
                    api: api_name.clone(),
                    tag: tag_name.clone(),
                    abi: abi_name,
                    dir: dir.display().to_string(),
                });
            }
        }
    }
    out.sort_by(|a, b| {
        let na: f64 = a.api.replace("android-", "").parse().unwrap_or(0.0);
        let nb: f64 = b.api.replace("android-", "").parse().unwrap_or(0.0);
        if (na - nb).abs() > f64::EPSILON {
            return nb.partial_cmp(&na).unwrap_or(std::cmp::Ordering::Equal);
        }
        if a.play != b.play {
            return if a.play { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.tag.cmp(&b.tag)
    });
    out
}

const AVD_PROTECTED: [&str; 13] = [
    "avdid",
    "avd.ini.displayname",
    "abi.type",
    "hw.cpu.arch",
    "hw.lcd.width",
    "hw.lcd.height",
    "hw.lcd.density",
    "image.sysdir.1",
    "target",
    "tag.id",
    "tag.display",
    "tag.ids",
    "tag.displaynames",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOut {
    #[serde(flatten)]
    pub avd: Avd,
    pub device: String,
    pub image: String,
    pub extra_keys: usize,
    pub ignored_extra: Vec<String>,
}

pub fn create_avd(store: &Store, o: &Map<String, Value>) -> Result<CreateOut, String> {
    let sdk = sdk_path(store);
    if sdk.is_empty() {
        return Err("先选择 Android SDK 根目录".into());
    }
    let s = |k: &str| o.get(k).map(|v| v.as_str().unwrap_or(&v.to_string()).to_string()).unwrap_or_default();
    let raw = s("name").trim().to_string();
    if raw.is_empty() {
        return Err("给模拟器起个名字".into());
    }
    if !regex::Regex::new(r"^[A-Za-z][A-Za-z0-9_.\-]{0,63}$").unwrap().is_match(&raw) {
        return Err("名称要以字母开头，只能用字母、数字、下划线、点和短横线（最多 64 个字符）".into());
    }
    let home = avd_home();
    if home.join(format!("{}.ini", raw)).is_file() || home.join(format!("{}.avd", raw)).is_dir() {
        return Err(format!("已经有同名模拟器了：{}", raw));
    }
    let device_id = s("deviceId");
    let dev = devices()
        .into_iter()
        .find(|d| d.id == device_id)
        .ok_or_else(|| format!("没有这个设备定义：{}", device_id))?;
    let image_pkg = s("imagePath");
    let img = system_images(store)
        .into_iter()
        .find(|i| i.pkg == image_pkg)
        .ok_or_else(|| format!("这个系统镜像在本机不存在：{}", image_pkg))?;

    let dir = home.join(format!("{}.avd", raw));
    let ini_path = home.join(format!("{}.ini", raw));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let num_or = |k: &str, min: f64, max: f64, def: f64| -> i64 {
        let n = o.get(k).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
        match n {
            Some(n) if n > 0.0 => n.clamp(min, max).round() as i64,
            _ => def as i64,
        }
    };
    let bool_or = |k: &str, def: &str| -> String {
        let v = s(k);
        if v.trim().is_empty() {
            return def.to_string();
        }
        let low = v.to_lowercase();
        if ["yes", "true", "1", "on"].contains(&low.as_str()) { "yes".into() } else { "no".into() }
    };
    let one_of = |k: &str, list: &[&str], def: &str| -> String {
        let low = s(k).to_lowercase();
        if list.contains(&low.as_str()) { low } else { def.to_string() }
    };

    let ram = num_or("ram", 1024.0, 8192.0, 4096.0);
    let cores = num_or("cores", 1.0, 16.0, 4.0);
    let heap = num_or("heap", 16.0, 2048.0, 256.0);
    let has_gb = o.get("storageGb").map(|v| !v.to_string().trim_matches('"').is_empty()).unwrap_or(false);
    let storage_gb = if has_gb {
        num_or("storageGb", 1.0, 2048.0, 8.0)
    } else {
        (num_or("storage", 512.0, 2_097_152.0, 8192.0) / 1024).max(1)
    };
    let sdcard_mb = num_or("sdcardMb", 64.0, 131_072.0, 512.0);
    let sdcard_mb = if o.get("sdcardMb").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0 { sdcard_mb } else { 0 };
    let gpu = one_of("gpu", &["auto", "host", "swiftshader_indirect", "angle_indirect", "off"], "auto");
    let landscape = dev.form == "tv" || dev.w > dev.h;
    let orient = one_of("orientation", &["auto", "portrait", "landscape"], "auto");
    let camera = ["emulated", "none", "webcam0"];
    let api_dir = img.api.clone();
    let abi = img.abi.clone();
    let tag = img.tag.clone();
    let display_name = {
        let d = s("display");
        if d.is_empty() { dev.name.clone() } else { d }
    };

    let mut lines: Vec<String> = vec![
        format!("AvdId={}", raw),
        format!("avd.ini.displayname={}", display_name),
        "avd.ini.encoding=UTF-8".into(),
        format!("abi.type={}", abi),
        format!("hw.cpu.arch={}", abi),
        format!("hw.cpu.ncore={}", cores),
        format!("hw.ramSize={}", ram),
        format!("vm.heapSize={}", heap),
        format!("disk.dataPartition.size={}G", storage_gb),
        format!("hw.lcd.width={}", dev.w),
        format!("hw.lcd.height={}", dev.h),
        format!("hw.lcd.density={}", dev.dpi),
        format!(
            "hw.initialOrientation={}",
            if orient == "auto" { if landscape { "landscape" } else { "portrait" } } else { &orient }
        ),
        "skin.dynamic=yes".into(),
        format!("showDeviceFrame={}", bool_or("deviceFrame", "no")),
        "hw.gpu.enabled=yes".into(),
        format!("hw.gpu.mode={}", gpu),
        format!("hw.keyboard={}", bool_or("keyboard", "yes")),
        "hw.mainKeys=no".into(),
        "hw.dPad=no".into(),
        "hw.trackBall=no".into(),
        format!("hw.battery={}", bool_or("battery", "yes")),
        format!("hw.gps={}", bool_or("gps", "yes")),
        format!("hw.audioInput={}", bool_or("audioInput", "yes")),
        format!("hw.camera.back={}", one_of("cameraBack", &camera, "emulated")),
        format!("hw.camera.front={}", one_of("cameraFront", &camera, "emulated")),
        format!("hw.sensors.orientation={}", bool_or("sensors", "yes")),
        format!("hw.sensors.magnetometer={}", bool_or("sensors", "yes")),
        format!("hw.sensors.proximity={}", bool_or("sensors", "yes")),
        format!("hw.sensors.accelerometer={}", bool_or("sensors", "yes")),
        format!("hw.sensors.gyroscope={}", bool_or("sensors", "yes")),
        format!("hw.sdCard={}", if sdcard_mb > 0 { "yes" } else { "no" }),
        format!("sdcard.size={}", if sdcard_mb > 0 { format!("{}M", sdcard_mb) } else { "0M".into() }),
        format!("hw.device.name={}", dev.id),
        format!("hw.device.manufacturer={}", if dev.oem.is_empty() { "Google".to_string() } else { dev.oem.clone() }),
        format!("image.sysdir.1={}", ["system-images", &api_dir, &tag, &abi, ""].join("\\")),
        format!("tag.id={}", tag),
        format!("tag.display={}", tag),
        format!("tag.ids={}", tag),
        format!("tag.displaynames={}", tag),
        format!("PlayStore.enabled={}", if img.play { "true" } else { "false" }),
        format!("target={}", api_dir),
        format!("runtime.network.latency={}", one_of("netDelay", &["none", "gprs", "edge", "umts"], "none")),
        format!(
            "runtime.network.speed={}",
            one_of("netSpeed", &["full", "gsm", "hscsd", "gprs", "edge", "umts", "hsdpa", "lte"], "full")
        ),
    ];

    // 额外参数：覆盖同名键（受保护的键除外）
    let mut applied = 0usize;
    let mut ignored: Vec<String> = Vec::new();
    for raw_line in s("extra").lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let Some(i) = line.find('=') else {
            ignored.push(line.to_string());
            continue;
        };
        if i == 0 {
            ignored.push(line.to_string());
            continue;
        }
        let k = line[..i].trim().to_string();
        let v = line[i + 1..].trim().to_string();
        if !regex::Regex::new(r"^[A-Za-z0-9_.\-]+$").unwrap().is_match(&k) {
            ignored.push(line.to_string());
            continue;
        }
        if AVD_PROTECTED.contains(&k.to_lowercase().as_str()) {
            ignored.push(format!("{}（受保护，已忽略）", k));
            continue;
        }
        let mut replaced = false;
        for l in lines.iter_mut() {
            if let Some(j) = l.find('=') {
                if l[..j] == k {
                    *l = format!("{}={}", k, v);
                    replaced = true;
                    break;
                }
            }
        }
        if !replaced {
            lines.push(format!("{}={}", k, v));
        }
        applied += 1;
    }

    std::fs::write(dir.join("config.ini"), format!("{}\n", lines.join("\n"))).map_err(|e| e.to_string())?;
    std::fs::write(
        &ini_path,
        ["avd.ini.encoding=UTF-8".to_string(), format!("path={}", dir.display()), format!("path.rel=avd\\{}.avd", raw), format!("target={}", api_dir), String::new()].join("\n"),
    )
    .map_err(|e| e.to_string())?;

    Ok(CreateOut {
        avd: read_avd(&raw)?,
        device: dev.id,
        image: img.pkg,
        extra_keys: applied,
        ignored_extra: ignored,
    })
}
