//! adb 选用：手动 → ADB_PATH → PATH → 常见 SDK 目录 → 随包兜底
//! 「系统装了就用系统的，没装才用内置那份」

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub source: String,
    pub source_text: String,
    pub exists: bool,
}

pub fn source_text(source: &str) -> &'static str {
    match source {
        "manual" => "手动指定",
        "env" => "环境变量 ADB_PATH",
        "path" => "系统 PATH",
        "sdk" => "SDK 目录",
        "bundled" => "随包内置",
        _ => "未找到",
    }
}

fn push(list: &mut Vec<Candidate>, p: PathBuf, source: &str) {
    if p.as_os_str().is_empty() {
        return;
    }
    let key = p.to_string_lossy().to_lowercase();
    if list.iter().any(|c| c.path.to_lowercase() == key) {
        return;
    }
    list.push(Candidate {
        exists: p.exists(),
        path: p.to_string_lossy().to_string(),
        source: source.to_string(),
        source_text: source_text(source).to_string(),
    });
}

/// SDK 候选根目录（模拟器页找 emulator.exe 用，和 adb 选取解耦）
pub fn sdk_roots() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for k in ["ANDROID_SDK_ROOT", "ANDROID_HOME"] {
        if let Ok(v) = std::env::var(k) {
            if !v.trim().is_empty() {
                out.push(PathBuf::from(v));
            }
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        out.push(PathBuf::from(local).join("Android").join("Sdk"));
    }
    out.push(PathBuf::from("D:\\Env\\Windows\\android\\sdk"));
    out.push(PathBuf::from("C:\\Android\\Sdk"));
    // 当前 adb 若在 <sdk>\platform-tools 下，把上一级也算上
    if let Ok(p) = std::env::var("PATH") {
        for seg in p.split(';') {
            let dir = PathBuf::from(seg);
            if let Some(name) = dir.file_name().and_then(|s| s.to_str()) {
                if name.eq_ignore_ascii_case("platform-tools") {
                    if let Some(root) = dir.parent() {
                        let mut r = root.to_path_buf();
                        out.push(std::mem::take(&mut r));
                    }
                }
            }
        }
    }
    let mut dedup: Vec<PathBuf> = Vec::new();
    for p in out {
        let k = p.to_string_lossy().to_lowercase();
        if !dedup.iter().any(|x| x.to_string_lossy().to_lowercase() == k) {
            dedup.push(p);
        }
    }
    dedup
}

pub fn sdk_bin_dirs() -> Vec<PathBuf> {
    sdk_roots()
        .into_iter()
        .map(|r| r.join("platform-tools"))
        .collect()
}

/// 解析候选清单（manual 为空表示用户没有手动指定）
pub fn resolve(manual: &str, bundled_dir: &Path) -> Vec<Candidate> {
    let mut list: Vec<Candidate> = Vec::new();

    if !manual.trim().is_empty() {
        push(&mut list, PathBuf::from(manual.trim()), "manual");
    }
    if let Ok(v) = std::env::var("ADB_PATH") {
        if !v.trim().is_empty() {
            push(&mut list, PathBuf::from(v.trim()), "env");
        }
    }
    if let Ok(p) = std::env::var("PATH") {
        for seg in p.split(';') {
            if seg.trim().is_empty() {
                continue;
            }
            let exe = PathBuf::from(seg).join("adb.exe");
            if exe.exists() {
                push(&mut list, exe, "path");
            }
        }
    }
    for d in sdk_bin_dirs() {
        push(&mut list, d.join("adb.exe"), "sdk");
    }
    push(&mut list, bundled_dir.join("adb.exe"), "bundled");
    list
}

/// 选出第一个存在的候选，返回 (path, source)
pub fn pick(list: &[Candidate]) -> (Option<PathBuf>, String) {
    if let Some(c) = list.iter().find(|c| c.exists) {
        return (Some(PathBuf::from(&c.path)), c.source.clone());
    }
    (None, "none".into())
}

pub fn resolve_pick(manual: &str, bundled_dir: &Path) -> (Option<PathBuf>, String, Vec<Candidate>) {
    let list = resolve(manual, bundled_dir);
    let (p, s) = pick(&list);
    (p, s, list)
}
