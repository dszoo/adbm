//! 文件：手机端增删改查、本机栏、预览

use crate::paths::{human_size, sh_quote};
use crate::runner::{Adb, RunOpts};
use base64::Engine;
use regex::Regex;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub dir: bool,
    pub link: String,
    pub size: u64,
    pub mtime: String,
    pub owner: String,
    pub mode: String,
    pub path: String,
}

#[derive(Serialize)]
pub struct DirList {
    pub path: String,
    pub entries: Vec<FsEntry>,
}

#[derive(Serialize)]
pub struct OpResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEntry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub mtime: String,
    pub path: String,
    pub hidden: bool,
}

#[derive(Serialize)]
pub struct LocalList {
    pub path: String,
    pub entries: Vec<LocalEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub raw: String,
    pub mode: String,
    pub owner: String,
    pub size: u64,
    pub mtime: String,
    pub error: String,
}

#[derive(Serialize)]
pub struct DuResult {
    pub size: String,
    pub path: String,
    pub raw: String,
}

pub const PROTECTED: [&str; 8] = [
    "/",
    "/sdcard",
    "/storage",
    "/storage/emulated",
    "/storage/emulated/0",
    "/data",
    "/system",
    "/vendor",
];

fn trim_slash(s: &str) -> String {
    s.trim_end_matches('/').to_string()
}

fn is_protected(p: &str) -> bool {
    let clean = trim_slash(p);
    PROTECTED.iter().any(|x| *x == clean)
}

fn parse_ls_line(line: &str) -> Option<FsEntry> {
    let new_re = Regex::new(
        r"^([-dl])[rwxstST-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.*)$",
    )
    .unwrap();
    let old_re = Regex::new(
        r"^([-dl])[rwxstST-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2})\s+(.*)$",
    )
    .unwrap();
    let owner_re = Regex::new(r"^[-dl][rwxstST-]{9}[.+@]?\s+\d+\s+(\S+)").unwrap();

    let (dir, size, mtime, mut name) = if let Some(c) = new_re.captures(line) {
        (&c[1] == "d", c[2].parse::<u64>().unwrap_or(0), format!("{} {}", &c[3], &c[4]), c[5].to_string())
    } else if let Some(c) = old_re.captures(line) {
        (&c[1] == "d", c[2].parse::<u64>().unwrap_or(0), c[3].to_string(), c[4].to_string())
    } else {
        return None;
    };

    name = name.trim_end().to_string();
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut link = String::new();
    if let Some(i) = name.find(" -> ") {
        link = name[i + 4..].to_string();
        name.truncate(i);
    }
    let owner = owner_re
        .captures(line)
        .map(|c| c[1].to_string())
        .unwrap_or_default();
    Some(FsEntry {
        dir,
        size,
        mtime,
        name,
        link,
        owner,
        mode: line.chars().take(10).collect(),
        path: String::new(),
    })
}

pub fn list_dir(adb: &Adb, serial: &str, remote: &str) -> Result<DirList, String> {
    let p = if remote.trim().is_empty() || remote.trim() == "/" {
        "/".to_string()
    } else {
        trim_slash(remote.trim())
    };
    // 末尾必须带 /：toybox 的 ls 遇到符号链接只回显链接本身
    let ls_target = if p == "/" { "/".to_string() } else { format!("{}/", p) };
    let r = adb.shell(serial, &format!("ls -la {}", sh_quote(&ls_target)), RunOpts::t(30_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let low = text.to_lowercase();
    if low.contains("no such file or directory") {
        return Err(format!("目录不存在：{}", p));
    }
    if low.contains("permission denied") {
        return Err(format!("没有权限访问：{}", p));
    }
    if low.contains("not a directory") {
        return Err(format!("不是目录：{}", p));
    }

    let mut entries: Vec<FsEntry> = Vec::new();
    for line in text.lines() {
        if let Some(mut e) = parse_ls_line(line) {
            e.path = if p == "/" { format!("/{}", e.name) } else { format!("{}/{}", p, e.name) };
            entries.push(e);
        }
    }
    entries.sort_by(|a, b| {
        if a.dir != b.dir {
            return if a.dir { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });
    Ok(DirList { path: p, entries })
}

pub fn mkdir(adb: &Adb, serial: &str, remote: &str) -> Result<OpResult, String> {
    if is_protected(remote) {
        return Err("不能在这里新建同名目录".into());
    }
    let r = adb.shell(serial, &format!("mkdir -p {}", sh_quote(remote)), RunOpts::t(20_000));
    let msg = r.all();
    if !msg.is_empty() {
        let low = msg.to_lowercase();
        if low.contains("denied") || low.contains("no such") || low.contains("read-only") {
            return Err(msg);
        }
    }
    Ok(OpResult { ok: true, message: String::new() })
}

pub fn rename(adb: &Adb, serial: &str, from: &str, to: &str) -> Result<OpResult, String> {
    if is_protected(from) {
        return Err("受保护的目录不允许重命名".into());
    }
    let r = adb.shell(
        serial,
        &format!("mv {} {}", sh_quote(from), sh_quote(to)),
        RunOpts::t(30_000),
    );
    let msg = r.all();
    if !msg.is_empty() {
        let low = msg.to_lowercase();
        if ["denied", "no such", "read-only", "exists"].iter().any(|k| low.contains(k)) {
            return Err(msg);
        }
    }
    Ok(OpResult { ok: true, message: String::new() })
}

#[derive(Serialize)]
pub struct DeleteItem {
    pub path: String,
    pub ok: bool,
    pub message: String,
}

pub fn delete(adb: &Adb, serial: &str, list: &[String]) -> Vec<DeleteItem> {
    let mut out = Vec::new();
    for p in list {
        if is_protected(p) || trim_slash(p).is_empty() {
            out.push(DeleteItem {
                path: p.clone(),
                ok: false,
                message: "受保护的目录，拒绝删除".into(),
            });
            continue;
        }
        let r = adb.shell(serial, &format!("rm -rf {}", sh_quote(&trim_slash(p))), RunOpts::t(60_000));
        let msg = r.all();
        let low = msg.to_lowercase();
        out.push(DeleteItem {
            path: p.clone(),
            ok: !(low.contains("denied") || low.contains("read-only")),
            message: msg,
        });
    }
    out
}

pub fn pull_items(adb: &Adb, serial: &str, items: &[String], local_dir: &str) -> Result<Vec<DeleteItem>, String> {
    let dir = PathBuf::from(local_dir);
    crate::paths::ensure_dir(&dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for remote in items {
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "pull".into(),
            remote.clone(),
            dir.display().to_string(),
        ];
        let r = adb.run(&args, RunOpts::t(1_800_000));
        let msg = r.all();
        let low = msg.to_lowercase();
        out.push(DeleteItem {
            path: remote.clone(),
            ok: r.ok && !(low.contains("error:") || low.contains("failed") || low.contains("no such file")),
            message: msg.lines().last().unwrap_or("").to_string(),
        });
    }
    Ok(out)
}

pub fn push_files(adb: &Adb, serial: &str, locals: &[String], remote_dir: &str) -> Result<OpResult, String> {
    if locals.is_empty() {
        return Err("没有要上传的文件".into());
    }
    let dir = {
        let d = trim_slash(remote_dir.trim());
        if d.is_empty() { "/sdcard".to_string() } else { d }
    };
    let mut msgs: Vec<String> = Vec::new();
    let mut ok = true;
    for f in locals {
        let name = Path::new(f)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(f.as_str())
            .to_string();
        // 逐个拼全路径：只给目录时设备端会把长文件名截断（连扩展名一起丢）
        let target = format!("{}/{}", dir, name);
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "push".into(),
            f.clone(),
            target,
        ];
        let r = adb.run(&args, RunOpts::t(1_800_000));
        let msg = r.all();
        let low = msg.to_lowercase();
        if !(r.ok && !(low.contains("error:") || low.contains("failed"))) {
            ok = false;
        }
        if !msg.is_empty() {
            msgs.push(msg);
        }
    }
    Ok(OpResult { ok, message: msgs.join("\n") })
}

pub fn dir_size(adb: &Adb, serial: &str, remote: &str) -> DuResult {
    let r = adb.shell(serial, &format!("du -sh '{}' 2>/dev/null || echo '?'", remote), RunOpts::t(120_000));
    let line = r
        .all()
        .lines()
        .last()
        .unwrap_or("")
        .trim()
        .to_string();
    let mut it = line.splitn(2, char::is_whitespace);
    let size = it.next().unwrap_or("?").to_string();
    let path = it.next().unwrap_or(remote).trim().to_string();
    DuResult { size, path, raw: line }
}

pub fn file_stat(adb: &Adb, serial: &str, remote: &str) -> FileStat {
    let r = adb.shell(serial, &format!("ls -ld '{}' 2>&1", remote), RunOpts::t(20_000));
    let text = r.all();
    let first = text.lines().next().unwrap_or("").to_string();
    match parse_ls_line(&first) {
        Some(e) => FileStat {
            raw: first,
            mode: e.mode,
            owner: e.owner,
            size: e.size,
            mtime: e.mtime,
            error: String::new(),
        },
        None => FileStat {
            raw: first,
            mode: String::new(),
            owner: String::new(),
            size: 0,
            mtime: String::new(),
            error: text.chars().take(160).collect(),
        },
    }
}

// ---------------------------------------------------------------- 本机栏

pub fn local_list(dir: &str, show_hidden: bool) -> Result<LocalList, String> {
    let p = if dir.trim().is_empty() {
        crate::paths::downloads_dir()
    } else {
        PathBuf::from(dir)
    };
    let rd = std::fs::read_dir(&p).map_err(|e| format!("读取目录失败：{}", e))?;
    let mut entries = Vec::new();
    for it in rd.flatten() {
        let name = it.file_name().to_string_lossy().to_string();
        let hidden = name.starts_with('.');
        if hidden && !show_hidden {
            continue;
        }
        let meta = match it.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        entries.push(LocalEntry {
            name,
            dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            mtime: meta
                .modified()
                .ok()
                .map(|t| {
                    let dt: chrono::DateTime<chrono::Local> = t.into();
                    dt.format("%Y-%m-%d %H:%M").to_string()
                })
                .unwrap_or_default(),
            path: it.path().display().to_string(),
            hidden,
        });
    }
    entries.sort_by(|a, b| {
        if a.dir != b.dir {
            return if a.dir { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });
    Ok(LocalList { path: p.display().to_string(), entries })
}

/// 本机删除走回收站，目录一律拒删
pub fn local_delete(paths: &[String]) -> Vec<DeleteItem> {
    let mut out = Vec::new();
    for p in paths {
        let pb = PathBuf::from(p);
        if pb.is_dir() {
            out.push(DeleteItem { path: p.clone(), ok: false, message: "目录不支持在这里删除".into() });
            continue;
        }
        let r = trash::delete(&pb);
        out.push(DeleteItem {
            path: p.clone(),
            ok: r.is_ok(),
            message: r.err().map(|e| e.to_string()).unwrap_or_default(),
        });
    }
    out
}

// ---------------------------------------------------------------- 预览

/// 字段与旧版 `previewFile()` 一致：kind = image / text / binary / apk / toolarge / error，
/// 用不到的字段直接不出现（渲染层按 kind 取对应字段）
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub kind: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badging: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn ext_of(name: &str) -> String {
    name.rsplit('.').next().unwrap_or("").to_lowercase()
}

fn is_image_ext(name: &str) -> bool {
    matches!(ext_of(name).as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp")
}

fn is_text_ext(name: &str) -> bool {
    matches!(
        ext_of(name).as_str(),
        "txt" | "log" | "json" | "xml" | "md" | "csv" | "ini" | "conf" | "properties" | "sh"
            | "js" | "java" | "kt" | "html" | "css" | "yml" | "yaml"
    )
}

const MAX_IMG: u64 = 16 * 1024 * 1024;
const MAX_TEXT: usize = 60_000;

pub fn preview(adb: &Adb, serial: &str, remote: &str) -> Preview {
    let name = remote.rsplit('/').next().unwrap_or(remote).to_string();
    let st = file_stat(adb, serial, remote);
    if !st.error.is_empty() {
        return Preview {
            kind: "error".into(),
            name,
            error: Some(st.error),
            ..Default::default()
        };
    }
    let size = st.size;

    if ext_of(&name) == "apk" {
        // APK：拉到临时文件交给随包 aapt2 读元信息
        let tmp = crate::paths::temp_dir()
            .join(format!("adbm-preview-{}.apk", chrono::Local::now().timestamp_millis()));
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "pull".into(),
            remote.into(),
            tmp.display().to_string(),
        ];
        let r = adb.run(&args, RunOpts::t(180_000));
        if !r.ok {
            return Preview {
                kind: "error".into(),
                name,
                error: Some(format!("APK 拉取失败：{}", r.stderr.trim())),
                ..Default::default()
            };
        }
        let badging = crate::appmeta::dump_badging(&tmp);
        let _ = std::fs::remove_file(&tmp);
        return Preview {
            kind: "apk".into(),
            name,
            size: Some(size),
            badging: Some(badging),
            ..Default::default()
        };
    }

    if is_image_ext(&name) {
        if size > MAX_IMG {
            return Preview { kind: "toolarge".into(), name, size: Some(size), ..Default::default() };
        }
        let args: Vec<String> = vec![
            "-s".into(),
            serial.into(),
            "exec-out".into(),
            format!("cat {}", remote),
        ];
        let (ok, _, buf, err) = adb.run_buf(&args, RunOpts::t(60_000));
        if !ok || buf.len() < 100 {
            return Preview {
                kind: "error".into(),
                name,
                error: Some(if ok { "读不到文件内容".into() } else { err.trim().to_string() }),
                ..Default::default()
            };
        }
        let mime = match ext_of(&name).as_str() {
            "png" => "image/png",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            _ => "image/jpeg",
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
        return Preview {
            kind: "image".into(),
            name,
            size: Some(size),
            mime: Some(mime.into()),
            data_url: Some(format!("data:{};base64,{}", mime, b64)),
            ..Default::default()
        };
    }

    if is_text_ext(&name) || size < 200 * 1024 {
        let r = adb.shell(serial, &format!("head -c {} {} 2>/dev/null", MAX_TEXT, sh_quote(remote)), RunOpts::t(30_000));
        let text = r.stdout;
        let head: String = text.chars().take(2000).collect();
        if !is_text_ext(&name) && head.chars().any(|c| (c as u32) < 0x20 && c != '\n' && c != '\r' && c != '\t') {
            return Preview { kind: "binary".into(), name, size: Some(size), ..Default::default() };
        }
        let truncated = size > MAX_TEXT as u64 || text.len() >= MAX_TEXT;
        let body: String = text.chars().take(MAX_TEXT).collect();
        return Preview {
            kind: "text".into(),
            name,
            size: Some(size),
            text: Some(body),
            truncated: Some(truncated),
            ..Default::default()
        };
    }

    Preview { kind: "binary".into(), name, size: Some(size), ..Default::default() }
}
