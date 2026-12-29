//! 投屏 / 输入注入 / 截图 / 录屏 / Monkey 压测

use crate::paths::sh_quote;
use crate::runner::{Adb, RunOpts};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

/// 整屏 PNG
pub fn screenshot(adb: &Adb, serial: &str) -> Vec<u8> {
    let args: Vec<String> = vec!["-s".into(), serial.into(), "exec-out".into(), "screencap".into(), "-p".into()];
    let (ok, _, buf, _) = adb.run_buf(&args, RunOpts::t(30_000));
    if ok { buf } else { Vec::new() }
}

static SIZES: OnceLock<Mutex<HashMap<String, (u32, u32)>>> = OnceLock::new();

pub fn screen_size(adb: &Adb, serial: &str) -> (u32, u32) {
    let map = SIZES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(v) = map.lock().unwrap().get(serial) {
        return *v;
    }
    let r = adb.shell(serial, "wm size", RunOpts::t(8_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let re_over = regex::Regex::new(r"Override size:\s*(\d+)x(\d+)").unwrap();
    let re_phys = regex::Regex::new(r"Physical size:\s*(\d+)x(\d+)").unwrap();
    let size = re_over
        .captures(&text)
        .or_else(|| re_phys.captures(&text))
        .map(|c| (c[1].parse::<u32>().unwrap_or(1080), c[2].parse::<u32>().unwrap_or(1920)))
        .unwrap_or((1080, 1920));
    map.lock().unwrap().insert(serial.to_string(), size);
    size
}

pub fn invalidate_size(serial: &str) {
    if let Some(map) = SIZES.get() {
        map.lock().unwrap().remove(serial);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub data_url: String,
    pub bytes: usize,
    pub ms: i64,
}

pub fn mirror_frame(adb: &Adb, serial: &str) -> Result<Frame, String> {
    let t0 = Instant::now();
    let buf = screenshot(adb, serial);
    if buf.len() < 100 {
        return Err("取帧失败".into());
    }
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    Ok(Frame {
        data_url: format!("data:image/png;base64,{}", b64),
        bytes: buf.len(),
        ms: t0.elapsed().as_millis() as i64,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameFile {
    pub url: String,
    pub path: String,
    pub bytes: usize,
    pub ms: i64,
}

/// 帧落盘：大图不走 IPC，渲染层直接 load 本地文件
pub fn mirror_frame_file(adb: &Adb, serial: &str, dir: &str) -> Result<FrameFile, String> {
    let t0 = Instant::now();
    let buf = screenshot(adb, serial);
    if buf.len() < 100 {
        return Err("取帧失败".into());
    }
    let base = if dir.is_empty() { crate::paths::mirror_dir() } else { std::path::PathBuf::from(dir) };
    let _ = std::fs::create_dir_all(&base);
    let file = base.join("adbtool-mirror-frame.png");
    std::fs::write(&file, &buf).map_err(|e| format!("写帧文件失败：{}", e))?;
    let path = file.display().to_string();
    let url = format!(
        "file:///{}?t={}",
        path.replace('\\', "/"),
        chrono::Local::now().timestamp_millis()
    );
    Ok(FrameFile { url, path, bytes: buf.len(), ms: t0.elapsed().as_millis() as i64 })
}

// ---------------------------------------------------------------- 输入注入

#[derive(Serialize)]
pub struct TapOut {
    pub ok: bool,
    pub out: String,
}

pub fn input_tap(adb: &Adb, serial: &str, x: f64, y: f64) -> TapOut {
    let r = adb.shell(serial, &format!("input tap {} {}", x.round() as i64, y.round() as i64), RunOpts::t(8_000));
    TapOut { ok: r.ok, out: format!("{}{}", r.stdout, r.stderr).trim().to_string() }
}

pub fn input_swipe(
    adb: &Adb,
    serial: &str,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    ms: f64,
) -> TapOut {
    let d = (if ms > 0.0 { ms } else { 200.0 }).clamp(60.0, 3000.0);
    let cmd = format!(
        "input swipe {} {} {} {} {}",
        x1.round() as i64,
        y1.round() as i64,
        x2.round() as i64,
        y2.round() as i64,
        d.round() as i64
    );
    let r = adb.shell(serial, &cmd, RunOpts::t(10_000));
    TapOut { ok: r.ok, out: format!("{}{}", r.stdout, r.stderr).trim().to_string() }
}

pub fn key_code(key: &str) -> Option<i64> {
    Some(match key {
        "back" => 4,
        "home" => 3,
        "recents" => 187,
        "power" => 26,
        "menu" => 82,
        "volumeUp" => 24,
        "volumeDown" => 25,
        "mute" => 164,
        "enter" => 66,
        "del" => 67,
        "wake" => 224,
        "sleep" => 223,
        "screenshot" => 120,
        other => other.parse::<i64>().ok()?,
    })
}

#[derive(Serialize)]
pub struct KeyOut {
    pub ok: bool,
    pub code: i64,
}

pub fn input_key(adb: &Adb, serial: &str, key: &str) -> Result<KeyOut, String> {
    let code = key_code(key).ok_or_else(|| format!("未知按键：{}", key))?;
    let r = adb.shell(serial, &format!("input keyevent {}", code), RunOpts::t(8_000));
    Ok(KeyOut { ok: r.ok, code })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextOut {
    pub ok: bool,
    pub out: String,
    pub had_cjk: bool,
    pub note: String,
}

/// `input text` 只吃 ASCII，中文剔掉并提示
pub fn input_text(adb: &Adb, serial: &str, text: &str) -> TextOut {
    let had_cjk = text.chars().any(|c| (c as u32) > 0x7f);
    let s: String = text.chars().filter(|c| (' '..='~').contains(c)).collect();
    if s.is_empty() {
        return TextOut { ok: false, out: String::new(), had_cjk, note: "只能输入英文/数字/符号".into() };
    }
    let r = adb.shell(serial, &format!("input text {}", sh_quote(&s)), RunOpts::t(15_000));
    TextOut {
        ok: r.ok,
        out: format!("{}{}", r.stdout, r.stderr).trim().to_string(),
        had_cjk,
        note: if had_cjk { "中文被剔除".into() } else { String::new() },
    }
}

// ---------------------------------------------------------------- 录屏

struct Rec {
    child: Child,
    remote: String,
    started_at: Instant,
    stopped_at: Option<Instant>,
    time_limit: i64,
    #[allow(dead_code)]
    err: Arc<Mutex<String>>,
    done: Arc<AtomicBool>,
}

static RECS: OnceLock<Mutex<HashMap<String, Rec>>> = OnceLock::new();

fn recs() -> &'static Mutex<HashMap<String, Rec>> {
    RECS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStart {
    pub remote: String,
    pub time_limit: i64,
    pub bitrate: i64,
}

pub fn record_start(adb: &Adb, serial: &str, time_limit: i64, bitrate: i64, size: &str) -> Result<RecordStart, String> {
    {
        let map = recs().lock().unwrap();
        if map.contains_key(serial) {
            return Err("已经在录了".into());
        }
    }
    let limit = time_limit.clamp(5, 180);
    let br = if bitrate > 0 { bitrate.max(500_000) } else { 6_000_000 };
    let remote = format!("/sdcard/adbtool-{}.mp4", chrono::Local::now().timestamp_millis());
    let mut args: Vec<String> = vec![
        "-s".into(),
        serial.into(),
        "shell".into(),
        "screenrecord".into(),
        "--time-limit".into(),
        limit.to_string(),
        "--bit-rate".into(),
        br.to_string(),
    ];
    if regex::Regex::new(r"^\d+x\d+$").unwrap().is_match(size) {
        args.push("--size".into());
        args.push(size.into());
    }
    args.push(remote.clone());

    let mut cmd = Command::new(
        adb.path()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "adb".to_string()),
    );
    cmd.args(&args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("启动录屏失败：{}", e))?;
    let err = Arc::new(Mutex::new(String::new()));
    let done = Arc::new(AtomicBool::new(false));
    if let Some(mut e) = child.stderr.take() {
        let err2 = err.clone();
        let done2 = done.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok(n) = e.read(&mut buf) {
                if n == 0 {
                    break;
                }
                err2.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
            done2.store(true, Ordering::SeqCst);
        });
    }
    recs().lock().unwrap().insert(
        serial.to_string(),
        Rec {
            child,
            remote: remote.clone(),
            started_at: Instant::now(),
            stopped_at: None,
            time_limit: limit,
            err,
            done,
        },
    );
    Ok(RecordStart { remote, time_limit: limit, bitrate: br })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStop {
    pub remote: String,
    pub secs: i64,
    pub finished: bool,
}

pub fn record_stop(adb: &Adb, serial: &str) -> Result<RecordStop, String> {
    if !recs().lock().unwrap().contains_key(serial) {
        return Err("当前没有在录屏".into());
    }
    // screenrecord 收到 SIGINT 才会写完 moov，所以远端发信号而不是杀本地进程
    let _ = adb.shell(
        serial,
        "pkill -INT screenrecord 2>/dev/null || killall -2 screenrecord 2>/dev/null || true",
        RunOpts::t(8_000),
    );
    let mut finished = false;
    for _ in 0..40 {
        let done = {
            let mut map = recs().lock().unwrap();
            let Some(rec) = map.get_mut(serial) else { break };
            rec.done.load(Ordering::SeqCst)
        };
        if done {
            finished = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    let mut map = recs().lock().unwrap();
    let Some(mut rec) = map.remove(serial) else {
        return Err("当前没有在录屏".into());
    };
    let stop_at = rec.stopped_at.unwrap_or_else(Instant::now);
    let _ = rec.child.wait();
    let secs = ((stop_at - rec.started_at).as_secs() as i64).max(0);
    Ok(RecordStop { remote: rec.remote.clone(), secs, finished })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStatus {
    pub running: bool,
    pub remote: String,
    pub secs: i64,
    pub time_limit: i64,
}

pub fn record_status(serial: &str) -> RecordStatus {
    let map = recs().lock().unwrap();
    match map.get(serial) {
        Some(rec) => RecordStatus {
            running: true,
            remote: rec.remote.clone(),
            secs: rec.started_at.elapsed().as_secs() as i64,
            time_limit: rec.time_limit,
        },
        None => RecordStatus { running: false, remote: String::new(), secs: 0, time_limit: 0 },
    }
}

pub fn kill_all_recorders() {
    let mut map = recs().lock().unwrap();
    for (_, mut rec) in map.drain() {
        let _ = rec.child.kill();
    }
}

// ---------------------------------------------------------------- Monkey

#[derive(Serialize, Clone, Debug)]
pub struct MonkeyCrash {
    #[serde(rename = "type")]
    pub kind: String,
    pub target: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonkeyOut {
    pub ok: bool,
    pub seed: i64,
    pub events: i64,
    pub throttle: i64,
    pub injected: String,
    pub dropped: String,
    pub finished: bool,
    pub anr: bool,
    pub crashes: Vec<MonkeyCrash>,
    pub text: String,
    pub code: i32,
}

pub fn monkey_run(
    adb: &Adb,
    serial: &str,
    pkg: &str,
    events: i64,
    seed: i64,
    throttle: i64,
) -> MonkeyOut {
    let ev = if events > 0 { events.clamp(10, 200_000) } else { 500 };
    let sd = if seed > 0 {
        seed
    } else {
        (chrono::Local::now().timestamp_millis() % 100_000).abs().max(1)
    };
    let th = if throttle > 0 { throttle.clamp(0, 2000) } else { 200 };
    let mut args: Vec<String> = vec!["-s".into(), serial.into(), "shell".into(), "monkey".into()];
    if !pkg.trim().is_empty() {
        args.push("-p".into());
        args.push(pkg.trim().into());
    }
    args.push("--throttle".into());
    args.push(th.to_string());
    args.push("-s".into());
    args.push(sd.to_string());
    for f in [
        "--ignore-crashes",
        "--ignore-timeouts",
        "--ignore-security-exceptions",
        "--monitor-native-crashes",
    ] {
        args.push(f.into());
    }
    args.push("-v".into());
    args.push(ev.to_string());

    let budget = (ev * (th + 120) + 60_000).min(900_000) as u64;
    let r = adb.run(&args, RunOpts::t(budget));
    let text = format!("{}{}", r.stdout, r.stderr);
    let first = |re: &str| -> String {
        regex::Regex::new(re)
            .ok()
            .and_then(|r| r.captures(&text))
            .map(|c| c[1].to_string())
            .unwrap_or_default()
    };
    let finished = text.contains("Monkey finished");
    let crash_re = regex::Regex::new(r"// (CRASH|NOT RESPONDING): ([^\n]+)").unwrap();
    let crashes: Vec<MonkeyCrash> = crash_re
        .captures_iter(&text)
        .map(|c| MonkeyCrash { kind: c[1].to_string(), target: c[2].trim().to_string() })
        .take(20)
        .collect();
    let anr = regex::Regex::new(r"ANR in ([\w.]+)").unwrap().is_match(&text);
    let tail: String = {
        let n = text.chars().count();
        text.chars().skip(n.saturating_sub(20_000)).collect()
    };
    MonkeyOut {
        ok: r.ok || finished,
        seed: sd,
        events: ev,
        throttle: th,
        injected: first(r"Events injected:\s*(\d+)"),
        dropped: first(r"Dropped:\s*(\d+)"),
        finished,
        anr,
        crashes,
        text: tail,
        code: r.code,
    }
}

/// 供命令层复用：不等待的短命令
pub fn quick(adb: &Adb, serial: &str, cmd: &str, timeout: u64) -> crate::runner::CmdResult {
    let mut opts = RunOpts::t(timeout).quiet();
    opts.timeout_ms = timeout;
    adb.shell(serial, cmd, opts)
}
