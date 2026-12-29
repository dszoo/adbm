//! 宿主侧能力：文件对话框、打开/定位、截图目录、缩略图、logcat 流。

use crate::state::{ok, App};
use adbm_core::paths;
use adbm_core::runner::{spawn_stream, RunOpts};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

// ---------------------------------------------------------------- 对话框

pub fn pick_file(title: &str, exts: &[&str]) -> Option<PathBuf> {
    let mut d = rfd::FileDialog::new().set_title(title);
    if !exts.is_empty() {
        d = d.add_filter("支持的文件", exts);
    }
    d.pick_file()
}

pub fn pick_files(title: &str, exts: &[&str]) -> Vec<PathBuf> {
    let mut d = rfd::FileDialog::new().set_title(title);
    if !exts.is_empty() {
        d = d.add_filter("支持的文件", exts);
    }
    match d.pick_files() {
        Some(v) => v,
        None => Vec::new(),
    }
}

pub fn pick_dir(title: &str, start: Option<&str>) -> Option<PathBuf> {
    let mut d = rfd::FileDialog::new().set_title(title);
    if let Some(s) = start {
        if !s.is_empty() && Path::new(s).is_dir() {
            d = d.set_directory(s);
        }
    }
    d.pick_folder()
}

pub fn save_text(default_name: &str, content: &str, filters: &[(String, Vec<String>)]) -> Option<PathBuf> {
    let mut d = rfd::FileDialog::new()
        .set_title("保存文件")
        .set_file_name(default_name)
        .set_directory(documents_dir());
    for (name, exts) in filters {
        let list: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
        d = d.add_filter(name, &list);
    }
    let p = d.save_file()?;
    std::fs::write(&p, content).ok()?;
    Some(p)
}

// ---------------------------------------------------------------- 系统文件夹

pub fn desktop_dir() -> PathBuf {
    paths::home_dir().join("Desktop")
}
fn documents_dir() -> PathBuf {
    paths::home_dir().join("Documents")
}
fn music_dir() -> PathBuf {
    paths::home_dir().join("Music")
}

pub fn shell_folders() -> Value {
    json!({
        "home": paths::home_dir().display().to_string(),
        "downloads": paths::downloads_dir().display().to_string(),
        "pictures": paths::pictures_dir().display().to_string(),
        "desktop": desktop_dir().display().to_string(),
        "docs": documents_dir().display().to_string(),
        "music": music_dir().display().to_string(),
        "videos": paths::videos_dir().display().to_string()
    })
}

// ---------------------------------------------------------------- 打开 / 定位

#[cfg(windows)]
mod w {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    /// ShellExecuteW 打开路径 / URL，返回 0 表示成功（值 > 32 才对）
    pub fn shell_open(target: &str) -> bool {
        let op = wide("open");
        let file = wide(target);
        let r = unsafe { ShellExecuteW(std::ptr::null_mut(), op.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
        (r as isize) > 32
    }
}

pub fn open_path(p: &str) -> String {
    #[cfg(windows)]
    {
        if w::shell_open(p) {
            return String::new();
        }
        return "打开失败".to_string();
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        "当前系统不支持".to_string()
    }
}

pub fn show_item(p: &str) -> bool {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer").arg(format!("/select,{}", p)).spawn();
        true
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        false
    }
}

pub fn open_external(url: &str) -> Result<bool, String> {
    let u = url.trim();
    let low = u.to_lowercase();
    if !(low.starts_with("http://") || low.starts_with("https://")) {
        return Err("只允许打开 http/https 链接".into());
    }
    #[cfg(windows)]
    {
        if w::shell_open(u) {
            Ok(true)
        } else {
            Err("打开链接失败".into())
        }
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

// ---------------------------------------------------------------- 截图目录

pub fn shot_dir(app: &Arc<App>) -> PathBuf {
    let custom = app.store.setting("shotDir").as_str().unwrap_or("").to_string();
    let dir = if custom.is_empty() { paths::shot_root() } else { PathBuf::from(custom) };
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn capture_to_shot(app: &Arc<App>, serial: &str) -> Result<Value, String> {
    let buf = adbm_core::adb::screen::screenshot(&app.adb, serial);
    if buf.len() < 100 {
        return Err("截图失败：没拿到图像数据".into());
    }
    let dir = shot_dir(app);
    let stamp: String = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
    let safe: String = serial.chars().map(|c| if c == ':' || c == '.' { '_' } else { c }).collect();
    let file = dir.join(format!("{}_{}.png", safe, stamp));
    std::fs::write(&file, &buf).map_err(|e| format!("写入截图失败：{}", e))?;
    Ok(json!({"path": file.display().to_string(), "size": buf.len()}))
}

fn is_image(name: &str) -> bool {
    let n = name.to_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".bmp"].iter().any(|e| n.ends_with(e))
}

pub fn list_shots(app: &Arc<App>) -> Result<Value, String> {
    let dir = shot_dir(app);
    let rd = std::fs::read_dir(&dir).map_err(|e| format!("读截图目录失败：{}", e))?;
    let mut files: Vec<Value> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !is_image(&name) {
            continue;
        }
        let p = e.path();
        let Ok(md) = std::fs::metadata(&p) else { continue };
        if !md.is_file() {
            continue;
        }
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let created = md
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .filter(|v| *v > 0)
            .unwrap_or(mtime);
        files.push(json!({
            "name": name,
            "path": p.display().to_string(),
            "size": md.len(),
            "mtime": mtime,
            "created": created
        }));
    }
    files.sort_by(|a, b| {
        let ca = a.get("created").and_then(|v| v.as_i64()).unwrap_or(0);
        let cb = b.get("created").and_then(|v| v.as_i64()).unwrap_or(0);
        cb.cmp(&ca)
    });
    Ok(json!({"dir": dir.display().to_string(), "files": files}))
}

pub fn delete_shot(app: &Arc<App>, file: &str) -> Result<String, String> {
    let dir = std::fs::canonicalize(shot_dir(app)).unwrap_or_else(|_| shot_dir(app));
    let p = std::fs::canonicalize(file).unwrap_or_else(|_| PathBuf::from(file));
    let parent = p.parent().map(|x| x.to_path_buf()).unwrap_or_default();
    let name = p.file_name().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
    if parent != dir || !is_image(&name) {
        return Err("只能删除截图目录里的图片文件".into());
    }
    std::fs::remove_file(&p).map_err(|e| format!("删除失败：{}", e))?;
    Ok(p.display().to_string())
}

// ---------------------------------------------------------------- 缩略图

/// 本机文件悬停预览：小图直接给 dataURL（不缩放了，浏览器自己会缩）
pub fn thumb(p: &str) -> Value {
    let path = Path::new(p);
    let Ok(md) = std::fs::metadata(path) else {
        return json!({"dataUrl": "", "width": 0, "height": 0, "error": "读不到文件"});
    };
    if !md.is_file() || md.len() > 12 * 1024 * 1024 {
        return json!({"dataUrl": "", "width": 0, "height": 0, "error": "文件太大或不支持"});
    }
    let ext = path.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "",
    };
    if mime.is_empty() {
        return json!({"dataUrl": "", "width": 0, "height": 0, "error": "不是图片"});
    }
    match std::fs::read(path) {
        Ok(buf) => {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD.encode(buf);
            json!({"dataUrl": format!("data:{};base64,{}", mime, b64), "width": 0, "height": 0})
        }
        Err(e) => json!({"dataUrl": "", "width": 0, "height": 0, "error": e.to_string()}),
    }
}

// ---------------------------------------------------------------- logcat

pub fn logcat_start(app: &Arc<App>, serial: &str, pid: &str, token: Value) -> Result<bool, String> {
    logcat_stop(app, serial);
    let Some(adb_path) = app.adb.path() else {
        return Err("没找到 adb".into());
    };
    let mut args: Vec<String> = vec!["-s".into(), serial.into(), "logcat".into(), "-v".into(), "time".into()];
    if !pid.is_empty() {
        args.push(format!("--pid={}", pid));
    }
    let mut child = spawn_stream(&adb_path, &args).map_err(|e| format!("启动 logcat 失败：{}", e))?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return Err("logcat 没有输出管道".into());
    };
    let reader = BufReader::new(stdout);
    let app2 = app.clone();
    let ser = serial.to_string();
    let tk = token.clone();
    let ser1 = ser.clone();
    let tk1 = tk.clone();
    std::thread::spawn(move || {
        let mut buf: Vec<String> = Vec::new();
        let mut last = std::time::Instant::now();
        for line in reader.lines() {
            match line {
                Ok(l) => {
                    buf.push(l);
                    if buf.len() >= 60 || last.elapsed().as_millis() > 120 {
                        let text = buf.join("\n");
                        buf.clear();
                        last = std::time::Instant::now();
                        app2.emit(
                            "logcat:data",
                            json!({"serial": ser1.clone(), "text": text, "token": tk1.clone()}),
                        );
                    }
                }
                Err(_) => break,
            }
        }
        if !buf.is_empty() {
            app2.emit(
                "logcat:data",
                json!({"serial": ser1.clone(), "text": buf.join("\n"), "token": tk1.clone()}),
            );
        }
    });
    // 退出监视：进程结束后推 logcat:exit
    let app3 = app.clone();
    let ser3 = serial.to_string();
    let tk3 = token.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(700));
        let known = app3.logcat.lock().unwrap().contains_key(&ser3);
        if !known {
            break;
        }
        let code: Option<Option<i32>> = {
            let mut map = app3.logcat.lock().unwrap();
            match map.get_mut(&ser3) {
                None => Some(None),
                Some(run) => match run.child.try_wait() {
                    Ok(Some(st)) => {
                        let _ = st;
                        Some(st.code())
                    }
                    Ok(None) => None,
                    Err(_) => Some(None),
                },
            }
        };
        let Some(code) = code else { continue };
        let _ = app3.logcat.lock().unwrap().remove(&ser3);
        let msg = format!(
            "logcat 退出{}",
            code.map(|c| format!("（code {}）", c)).unwrap_or_default()
        );
        app3.emit(
            "logcat:exit",
            json!({"serial": ser3.clone(), "code": code, "msg": msg, "token": tk3.clone()}),
        );
        break;
    });
    let mut map = app.logcat.lock().unwrap();
    map.insert(serial.to_string(), crate::state::Logcat { child, token, serial: serial.to_string() });
    Ok(true)
}

pub fn logcat_stop(app: &Arc<App>, serial: &str) -> bool {
    let mut map = app.logcat.lock().unwrap();
    if let Some(mut run) = map.remove(serial) {
        let _ = run.child.kill();
        let _ = run.child.wait();
        true
    } else {
        false
    }
}

pub fn logcat_pid(adb: &adbm_core::runner::Adb, serial: &str, pkg: &str) -> String {
    adbm_core::adb::apps::pid_of(adb, serial, pkg)
}

pub fn logcat_clear(app: &Arc<App>, serial: &str) {
    let _ = app.adb.run(
        &vec!["-s".to_string(), serial.to_string(), "logcat".to_string(), "-c".to_string()],
        RunOpts::t(10_000).quiet(),
    );
}

