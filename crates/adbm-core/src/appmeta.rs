//! 应用中文名 / 图标：设备端 dumpsys 不含 label，只能把 APK 交给随包 aapt2 解析。
//! 快路径只取 ZIP 目录 + AndroidManifest.xml + resources.arsc + 图标，拼临时小包给 aapt2；
//! 失败再退回全量拉取。结果按 versionCode 缓存在 `%APPDATA%\ADB 手机管家\app-cache`。

use crate::paths;
use crate::runner::{Adb, RunOpts};
use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

// ---------------------------------------------------------------- aapt2 定位

pub fn find_aapt() -> String {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(v) = std::env::var("AAPT2") {
        cands.push(PathBuf::from(v));
    }
    if let Some(dir) = crate::bundled_dir() {
        cands.push(dir.join("aapt2").join("aapt2.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            cands.push(dir.join("resources").join("aapt2").join("aapt2.exe"));
        }
    }
    for root in [std::env::var("ANDROID_SDK_ROOT").ok(), std::env::var("ANDROID_HOME").ok(), Some("D:\\Env\\Windows\\android\\sdk".to_string())]
        .into_iter()
        .flatten()
    {
        let bt = PathBuf::from(root).join("build-tools");
        if let Ok(rd) = std::fs::read_dir(&bt) {
            let mut vs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            vs.sort();
            for v in vs.into_iter().rev() {
                cands.push(v.join("aapt2.exe"));
                cands.push(v.join("aapt.exe"));
            }
        }
    }
    for name in ["aapt2.exe", "aapt.exe"] {
        if let Some(p) = which(name) {
            cands.push(p);
        }
    }
    cands.into_iter().find(|p| p.exists()).map(|p| p.display().to_string()).unwrap_or_default()
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let p = dir.join(name);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

static AAPT: Mutex<Option<String>> = Mutex::new(None);

pub fn get_aapt() -> String {
    let mut g = AAPT.lock().unwrap();
    if g.is_none() {
        *g = Some(find_aapt());
    }
    g.clone().unwrap_or_default()
}

fn run_aapt(args: &[String], timeout: u64) -> (bool, String, String) {
    let aapt = get_aapt();
    if aapt.is_empty() {
        return (false, String::new(), "没找到 aapt2.exe".into());
    }
    let mut cmd = Command::new(&aapt);
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        return (false, String::new(), "启动 aapt2 失败".into());
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    return (false, String::new(), "aapt2 超时".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => return (false, String::new(), e.to_string()),
        }
    }
    let out = child.wait_with_output().ok();
    match out {
        Some(o) => (
            o.status.success(),
            String::from_utf8_lossy(&o.stdout).to_string(),
            String::from_utf8_lossy(&o.stderr).to_string(),
        ),
        None => (false, String::new(), "aapt2 无输出".into()),
    }
}

/// APK 预览用的原始 badging 文本
pub fn dump_badging(apk: &Path) -> String {
    if !apk.exists() {
        return "没有找到 APK 文件".into();
    }
    let args: Vec<String> = vec!["dump".into(), "badging".into(), apk.display().to_string()];
    let (ok, out, err) = run_aapt(&args, 60_000);
    let text = if ok {
        out
    } else if !err.trim().is_empty() {
        format!("aapt2 解析失败：{}", err.trim())
    } else {
        "aapt2 解析失败".into()
    };
    let text: String = text.chars().take(20_000).collect();
    if get_aapt().is_empty() {
        "没有 aapt2，无法解析 APK 元信息".into()
    } else {
        text
    }
}

fn parse_badging(text: &str) -> (String, String) {
    let app_re = Regex::new(r"^application-label(?:-([a-zA-Z-]+))?:'(.*)'$").unwrap();
    let icon_re = Regex::new(r"^application-icon-(\d+):'(.*)'$").unwrap();
    let base_re = Regex::new(r"^application: label='(.*?)' icon='(.*?)'").unwrap();
    let mut label = String::new();
    let mut icon = String::new();
    let mut icons: Vec<(u32, String)> = Vec::new();
    for line in text.lines() {
        if let Some(c) = app_re.captures(line) {
            let loc = c.get(1).map(|m| m.as_str().to_lowercase()).unwrap_or_default();
            if loc.is_empty() && label.is_empty() {
                label = c[2].to_string();
            }
            if loc == "zh" || loc == "zh-cn" {
                label = c[2].to_string();
            }
            continue;
        }
        if let Some(c) = icon_re.captures(line) {
            icons.push((c[1].parse().unwrap_or(0), c[2].to_string()));
            continue;
        }
        if let Some(c) = base_re.captures(line) {
            if label.is_empty() {
                label = c[1].to_string();
            }
            if icon.is_empty() {
                icon = c[2].to_string();
            }
        }
    }
    icons.sort_by(|a, b| b.0.cmp(&a.0));
    if let Some((_, best)) = icons.first() {
        icon = best.clone();
    }
    (label, icon)
}

// ---------------------------------------------------------------- 缓存

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NameInfo {
    pub label: String,
    pub icon: String,
    pub vc: String,
}

fn index_file() -> PathBuf {
    paths::app_cache_dir().join("index.json")
}

fn load_index() -> Map<String, Value> {
    std::fs::read_to_string(index_file())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn save_index(map: &Map<String, Value>) {
    let dir = paths::app_cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(s) = serde_json::to_string_pretty(&Value::Object(map.clone())) {
        let _ = std::fs::write(index_file(), s);
    }
}

pub fn list_cache() -> Map<String, Value> {
    load_index()
}

fn cache_get(pkg: &str, vc: &str) -> Option<NameInfo> {
    let idx = load_index();
    let it = idx.get(pkg)?.as_object()?;
    let stored_vc = it.get("vc").map(|v| v.to_string().trim_matches('"').to_string()).unwrap_or_default();
    if !vc.is_empty() && !stored_vc.is_empty() && stored_vc != vc {
        return None;
    }
    let label = it.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut icon_name = it.get("icon").and_then(|v| v.as_str()).unwrap_or("").to_string();
    // 旧缓存里的图标没做过白底处理：就地升一次级（不用回设备重拉 APK）
    if !icon_name.is_empty() && !icon_name.contains(&format!("@{}.png", ICON_REV)) {
        let dir = paths::app_cache_dir();
        if let Ok(buf) = std::fs::read(dir.join(&icon_name)) {
            if let Some(name) = save_icon(&dir, pkg, &stored_vc, &buf) {
                icon_name = name;
                let mut idx = load_index();
                if let Some(Value::Object(o)) = idx.get_mut(pkg) {
                    o.insert("icon".into(), json!(icon_name));
                    save_index(&idx);
                }
            }
        }
    }
    if icon_name.is_empty() {
        return if label.is_empty() { None } else { Some(NameInfo { label, icon: String::new(), vc: stored_vc }) };
    }
    let icon_path = paths::app_cache_dir().join(&icon_name);
    // 缓存里躺着的要不是图片（旧版本把 XML 资源也当图标存了），当没有图标，等下次解析重来
    let is_image = std::fs::read(&icon_path).map(|b| looks_like_image(&b)).unwrap_or(false);
    if !is_image {
        return if label.is_empty() { None } else { Some(NameInfo { label, icon: String::new(), vc: stored_vc }) };
    }
    Some(NameInfo { label, icon: icon_path.display().to_string(), vc: stored_vc })
}

pub fn clear_cache() -> bool {
    let idx = load_index();
    for (_, v) in idx.iter() {
        if let Some(icon) = v.get("icon").and_then(|x| x.as_str()) {
            if !icon.is_empty() {
                let _ = std::fs::remove_file(paths::app_cache_dir().join(icon));
            }
        }
    }
    save_index(&Map::new());
    true
}

// ---------------------------------------------------------------- 设备端读取

fn pm_path(adb: &Adb, serial: &str, pkg: &str) -> String {
    let r = adb.shell(serial, &format!("pm path {}", pkg), RunOpts::t(20_000));
    let text = format!("{}{}", r.stdout, r.stderr);
    let mut paths: Vec<String> = text
        .lines()
        .filter(|l| l.trim_start().starts_with("package:"))
        .map(|l| l.trim().trim_start_matches("package:").trim().to_string())
        .collect();
    if let Some(base) = paths.iter().find(|p| p.to_lowercase().ends_with("base.apk")).cloned() {
        return base;
    }
    if !paths.is_empty() {
        return paths.remove(0);
    }
    String::new()
}

fn remote_size(adb: &Adb, serial: &str, remote: &str) -> u64 {
    let r = adb.shell(serial, &format!("stat -c %s '{}' 2>/dev/null || echo 0", remote), RunOpts::t(15_000));
    r.stdout.lines().last().unwrap_or("0").trim().parse::<u64>().unwrap_or(0)
}

/// 读远端文件的一段（1-based 起点，走 exec-out 避免二进制换行转换）
fn fetch_range(adb: &Adb, serial: &str, remote: &str, start: u64, len: u64) -> Result<Vec<u8>, String> {
    let cmd = format!("tail -c +{} '{}' | head -c {}", start, remote, len);
    let args: Vec<String> = vec!["-s".into(), serial.into(), "exec-out".into(), cmd];
    let (ok, _, buf, err) = adb.run_buf(&args, RunOpts::t(900_000));
    if !ok && buf.is_empty() {
        return Err(if err.trim().is_empty() { "读取失败".into() } else { err.trim().chars().take(120).collect() });
    }
    Ok(buf)
}

#[derive(Clone, Copy, Debug)]
struct ZipEntry {
    method: u16,
    csize: u64,
    lho: u64,
}

fn rd16(b: &[u8], i: usize) -> u16 {
    if i + 2 > b.len() { 0 } else { u16::from_le_bytes([b[i], b[i + 1]]) }
}
fn rd32(b: &[u8], i: usize) -> u32 {
    if i + 4 > b.len() { 0 } else { u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) }
}

fn remote_zip_index(adb: &Adb, serial: &str, remote: &str, size: u64) -> Result<HashMap<String, ZipEntry>, String> {
    let tail_len = size.min(1024 * 1024);
    let tail_start = size - tail_len;
    let tail = fetch_range(adb, serial, remote, tail_start + 1, tail_len)?;
    let mut eocd: Option<usize> = None;
    if tail.len() >= 22 {
        for i in (0..=tail.len() - 22).rev() {
            if rd32(&tail, i) == 0x0605_4b50 {
                eocd = Some(i);
                break;
            }
        }
    }
    let eocd = eocd.ok_or_else(|| "读不到 ZIP 目录".to_string())?;
    let count = rd16(&tail, eocd + 10) as usize;
    let cd_start = rd32(&tail, eocd + 16) as i64;
    let mut off = cd_start - tail_start as i64;
    let mut map = HashMap::new();
    for _ in 0..count {
        if off < 0 || (off as usize) + 46 > tail.len() {
            break;
        }
        let o = off as usize;
        if rd32(&tail, o) != 0x0201_4b50 {
            break;
        }
        let method = rd16(&tail, o + 10);
        let csize = rd32(&tail, o + 20) as u64;
        let nlen = rd16(&tail, o + 28) as usize;
        let elen = rd16(&tail, o + 30) as usize;
        let clen = rd16(&tail, o + 32) as usize;
        let lho = rd32(&tail, o + 42) as u64;
        let name = String::from_utf8_lossy(&tail[o + 46..(o + 46 + nlen).min(tail.len())]).to_string();
        map.insert(name, ZipEntry { method, csize, lho });
        off += (46 + nlen + elen + clen) as i64;
    }
    Ok(map)
}

fn fetch_remote_entry(
    adb: &Adb,
    serial: &str,
    remote: &str,
    ent: ZipEntry,
    mut on_bytes: Option<&mut dyn FnMut(u64)>,
) -> Result<Vec<u8>, String> {
    let head = fetch_range(adb, serial, remote, ent.lho + 1, 30)?;
    if head.len() < 30 {
        return Err("读不到成员头".into());
    }
    let nlen = rd16(&head, 26) as u64;
    let elen = rd16(&head, 28) as u64;
    let start = ent.lho + 30 + nlen + elen;
    let raw = if ent.csize > 8 * 1024 * 1024 && on_bytes.is_some() {
        let chunk = 4 * 1024 * 1024u64;
        let mut parts: Vec<u8> = Vec::with_capacity(ent.csize as usize);
        let mut got: u64 = 0;
        while got < ent.csize {
            let want = chunk.min(ent.csize - got);
            let part = fetch_range(adb, serial, remote, start + got + 1, want)?;
            if part.is_empty() {
                break;
            }
            let plen = part.len() as u64;
            parts.extend_from_slice(&part);
            got += plen;
            if let Some(cb) = on_bytes.as_mut() {
                cb(got);
            }
            if plen < want {
                break;
            }
        }
        parts
    } else {
        fetch_range(adb, serial, remote, start + 1, ent.csize)?
    };
    if (raw.len() as u64) < ent.csize {
        return Err(format!("成员数据不完整（{}/{}）", raw.len(), ent.csize));
    }
    match ent.method {
        0 => Ok(raw),
        8 => {
            let mut out = Vec::new();
            flate2::read::DeflateDecoder::new(&raw[..])
                .read_to_end(&mut out)
                .map_err(|e| format!("解压失败：{}", e))?;
            Ok(out)
        }
        _ => Err("不支持的压缩方式".into()),
    }
}

// ---------------------------------------------------------------- 最小 ZIP

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    crc ^ 0xffff_ffff
}

fn make_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut centrals: Vec<u8> = Vec::new();
    let mut offset: u32 = 0;
    for (name, data) in files {
        let nm = name.as_bytes();
        let crc = crc32(data);
        let size = data.len() as u32;
        // local header
        let mut lh = [0u8; 30];
        lh[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
        lh[4..6].copy_from_slice(&20u16.to_le_bytes());
        lh[8..10].copy_from_slice(&0u16.to_le_bytes()); // store
        lh[14..18].copy_from_slice(&crc.to_le_bytes());
        lh[18..22].copy_from_slice(&size.to_le_bytes());
        lh[22..26].copy_from_slice(&size.to_le_bytes());
        lh[26..28].copy_from_slice(&(nm.len() as u16).to_le_bytes());
        out.extend_from_slice(&lh);
        out.extend_from_slice(nm);
        out.extend_from_slice(data);

        let mut ch = [0u8; 46];
        ch[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        ch[4..6].copy_from_slice(&20u16.to_le_bytes());
        ch[6..8].copy_from_slice(&20u16.to_le_bytes());
        ch[16..20].copy_from_slice(&crc.to_le_bytes());
        ch[20..24].copy_from_slice(&size.to_le_bytes());
        ch[24..28].copy_from_slice(&size.to_le_bytes());
        ch[28..30].copy_from_slice(&(nm.len() as u16).to_le_bytes());
        ch[42..46].copy_from_slice(&offset.to_le_bytes());
        centrals.extend_from_slice(&ch);
        centrals.extend_from_slice(nm);
        offset += 30 + nm.len() as u32 + size;
    }
    let cd_len = centrals.len() as u32;
    out.extend_from_slice(&centrals);
    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
    eocd[8..10].copy_from_slice(&(files.len() as u16).to_le_bytes());
    eocd[10..12].copy_from_slice(&(files.len() as u16).to_le_bytes());
    eocd[12..16].copy_from_slice(&cd_len.to_le_bytes());
    eocd[16..20].copy_from_slice(&offset.to_le_bytes());
    out.extend_from_slice(&eocd);
    out
}

fn read_zip_entry(path: &Path, name: &str) -> Option<Vec<u8>> {
    let buf = std::fs::read(path).ok()?;
    let start = buf.len().saturating_sub(70_000);
    let mut eocd: Option<usize> = None;
    if buf.len() >= 22 {
        for i in (start..=buf.len() - 22).rev() {
            if rd32(&buf, i) == 0x0605_4b50 {
                eocd = Some(i);
                break;
            }
        }
    }
    let eocd = eocd?;
    let count = rd16(&buf, eocd + 10) as usize;
    let mut off = rd32(&buf, eocd + 16) as usize;
    for _ in 0..count {
        if off + 46 > buf.len() || rd32(&buf, off) != 0x0201_4b50 {
            return None;
        }
        let method = rd16(&buf, off + 10);
        let csize = rd32(&buf, off + 20) as usize;
        let nlen = rd16(&buf, off + 28) as usize;
        let elen = rd16(&buf, off + 30) as usize;
        let clen = rd16(&buf, off + 32) as usize;
        let lho = rd32(&buf, off + 42) as usize;
        let nm = String::from_utf8_lossy(&buf[off + 46..(off + 46 + nlen).min(buf.len())]).to_string();
        if nm == name {
            if lho + 30 > buf.len() {
                return None;
            }
            let lnlen = rd16(&buf, lho + 26) as usize;
            let lelen = rd16(&buf, lho + 28) as usize;
            let s = lho + 30 + lnlen + lelen;
            let e = (s + csize).min(buf.len());
            let data = &buf[s..e];
            return match method {
                0 => Some(data.to_vec()),
                8 => {
                    let mut out = Vec::new();
                    flate2::read::DeflateDecoder::new(data).read_to_end(&mut out).ok()?;
                    Some(out)
                }
                _ => None,
            };
        }
        off += 46 + nlen + elen + clen;
    }
    None
}

// ---------------------------------------------------------------- 解析入口

pub type ProgressFn<'a> = &'a dyn Fn(&str, Option<f64>, &str);

fn quick_parse(adb: &Adb, serial: &str, remote: &str, say: ProgressFn) -> Result<(String, Option<Vec<u8>>), String> {
    let size = remote_size(adb, serial, remote);
    if size == 0 {
        return Err("读不到 APK 大小".into());
    }
    say("读取 APK 关键段", Some(8.0), "");
    let map = remote_zip_index(adb, serial, remote, size)?;
    let man = *map.get("AndroidManifest.xml").ok_or("这个 APK 结构不标准（缺 manifest / resources.arsc）")?;
    let arsc = *map.get("resources.arsc").ok_or("这个 APK 结构不标准（缺 manifest / resources.arsc）")?;
    let payload = (man.csize + arsc.csize) as f64;
    say("读取 APK 关键段", Some(20.0), "");
    let man_buf = fetch_remote_entry(adb, serial, remote, man, None)?;
    say(
        "读取 APK 关键段",
        Some(20.0 + (man.csize as f64 / payload) * 55.0),
        &format!("约 {:.1} MB / 包体 {:.1} MB", man.csize as f64 / 1048576.0, size as f64 / 1048576.0),
    );
    let mut on_bytes = |got: u64| {
        let pct = 20.0 + ((man.csize + got) as f64 / payload) * 55.0;
        let detail = format!(
            "约 {:.1} MB / 包体 {:.1} MB",
            (man.csize + got) as f64 / 1048576.0,
            size as f64 / 1048576.0
        );
        say("读取 APK 关键段", Some(pct), &detail);
    };
    let arsc_buf = fetch_remote_entry(adb, serial, remote, arsc, Some(&mut on_bytes))?;
    say("读取 APK 关键段", Some(80.0), "");

    let tmp = paths::temp_dir().join(format!("adbm-slim-{}.apk", chrono::Local::now().timestamp_millis()));
    let zip = make_zip(&[("AndroidManifest.xml", &man_buf), ("resources.arsc", &arsc_buf)]);
    std::fs::write(&tmp, &zip).map_err(|e| e.to_string())?;
    let args: Vec<String> = vec!["dump".into(), "badging".into(), tmp.display().to_string()];
    let (ok, out, err) = run_aapt(&args, 60_000);
    let _ = std::fs::remove_file(&tmp);
    if !ok {
        return Err(format!("aapt2 解析失败：{}", err.trim().chars().take(120).collect::<String>()));
    }
    let (label, icon) = parse_badging(&out);
    let icon_buf = map
        .get(&icon)
        .and_then(|ent| fetch_remote_entry(adb, serial, remote, *ent, None).ok());
    Ok((label, icon_buf))
}

fn pull_with_progress(adb: &Adb, serial: &str, remote: &str, local: &Path, say: ProgressFn) -> bool {
    let _ = std::fs::remove_file(local);
    let total = remote_size(adb, serial, remote);
    let args: Vec<String> = vec![
        "-s".into(),
        serial.into(),
        "pull".into(),
        remote.into(),
        local.display().to_string(),
    ];
    let mut cmd = Command::new(
        adb.path()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "adb".to_string()),
    );
    cmd.args(&args).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::runner::CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else { return false };
    let out = std::sync::Arc::new(Mutex::new(String::new()));
    let err = std::sync::Arc::new(Mutex::new(String::new()));
    if let Some(mut s) = child.stdout.take() {
        let sink = out.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
    }
    if let Some(mut s) = child.stderr.take() {
        let sink = err.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
    }
    // adb pull 在管道下不输出百分比，按落盘大小轮询
    let mut ok = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                ok = status.success();
                break;
            }
            Ok(None) => {
                if total > 0 {
                    let cur = std::fs::metadata(local).map(|m| m.len()).unwrap_or(0);
                    let pct = ((cur as f64 / total as f64) * 100.0).round().clamp(1.0, 99.0);
                    say(
                        "拉取 APK",
                        Some(5.0 + pct * 0.8),
                        &format!("{:.1} / {:.1} MB", cur as f64 / 1048576.0, total as f64 / 1048576.0),
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(400));
            }
            Err(_) => break,
        }
    }
    say("拉取 APK", Some(88.0), "");
    ok && local.exists()
}

/// 解析一个包的中文名与图标；命中缓存直接返回
pub fn resolve(adb: &Adb, serial: &str, pkg: &str, vc: &str, say: ProgressFn) -> Result<NameInfo, String> {
    if let Some(hit) = cache_get(pkg, vc) {
        return Ok(hit);
    }
    if get_aapt().is_empty() {
        return Err("缺少 aapt2.exe：请确认 resources\\aapt2\\aapt2.exe 存在，或设置 ANDROID_HOME".into());
    }
    say("定位 APK", Some(2.0), "");
    let remote = pm_path(adb, serial, pkg);
    if remote.is_empty() {
        return Err("设备上找不到这个包的 apk 路径".into());
    }

    let mut parsed = match quick_parse(adb, serial, &remote, say) {
        Ok(v) => Some(v),
        Err(e) => {
            say("快读失败，改为完整拉取", Some(5.0), &e);
            None
        }
    };

    if parsed.is_none() {
        let tmp = paths::temp_dir().join(format!("adbm-apk-{}.apk", chrono::Local::now().timestamp_millis()));
        let ok = pull_with_progress(adb, serial, &remote, &tmp, say);
        if !ok {
            let _ = std::fs::remove_file(&tmp);
            return Err("拉取 APK 失败".into());
        }
        say("解析名称", Some(88.0), "");
        let args: Vec<String> = vec!["dump".into(), "badging".into(), tmp.display().to_string()];
        let (ok, out, err) = run_aapt(&args, 60_000);
        if !ok {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("aapt2 解析失败：{}", err.trim().chars().take(120).collect::<String>()));
        }
        let (label, icon) = parse_badging(&out);
        let icon_buf = if icon.is_empty() { None } else { read_zip_entry(&tmp, &icon) };
        let _ = std::fs::remove_file(&tmp);
        parsed = Some((label, icon_buf));
    }

    let (label, icon_buf) = parsed.unwrap_or_default();
    say("保存缓存", Some(94.0), "");
    let mut icon_file = String::new();
    if let Some(buf) = icon_buf {
        if buf.len() > 100 {
            let dir = paths::app_cache_dir();
            let _ = std::fs::create_dir_all(&dir);
            if let Some(name) = save_icon(&dir, pkg, &vc, &buf) {
                icon_file = name;
            }
        }
    }
    let mut idx = load_index();
    idx.insert(
        pkg.to_string(),
        json!({ "label": label, "vc": vc, "icon": icon_file, "at": chrono::Local::now().timestamp_millis() }),
    );
    save_index(&idx);
    say("完成", Some(100.0), "");

    Ok(NameInfo {
        label,
        icon: if icon_file.is_empty() {
            String::new()
        } else {
            paths::app_cache_dir().join(&icon_file).display().to_string()
        },
        vc: vc.to_string(),
    })
}

/// 给离线预览用：图标转 dataURL
pub fn icon_data_url(path: &str) -> String {
    match std::fs::read(path) {
        Ok(buf) => format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(buf)),
        Err(_) => String::new(),
    }
}

// ---------------------------------------------------------------- 图标去白底

/// 图标缓存版本：处理逻辑变了就 +1，旧文件自然失效（不会读到没去白底的老图）
const ICON_REV: &str = "2";

/// 从四角往里灌水，把与边缘连通的纯白/近白像素抠成透明。
/// 国产 ROM 的 launcher 图标常把透明圆角图标裱在白色方块上（尤其是老式 mipmap），
/// 直接显示就是四个白角。只处理与边缘连通的区域，图标内部的白色部分不会被动。
fn strip_white_bg(buf: &[u8]) -> Option<Vec<u8>> {
    let mut dec = png::Decoder::new(std::io::Cursor::new(buf));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
    let mut reader = dec.read_info().ok()?;
    let mut raw = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut raw).ok()?;
    if info.color_type != png::ColorType::Rgba {
        return None;
    }
    let (w, h) = (info.width as usize, info.height as usize);
    if w < 8 || h < 8 || w > 1024 || h > 1024 {
        return None;
    }
    let mut px = raw[..info.buffer_size()].to_vec();

    // 近白判定：三通道都很亮，且彼此接近（避免把浅黄、浅蓝的图标底色抠掉）
    let near_white = |p: &[u8]| -> bool {
        let (r, g, b, a) = (p[0] as i32, p[1] as i32, p[2] as i32, p[3] as i32);
        a > 0 && r >= 232 && g >= 232 && b >= 232 && (r - b).abs() <= 14 && (r - g).abs() <= 14
    };

    let mut stack: Vec<usize> = Vec::new();
    for x in 0..w {
        stack.push(x);
        stack.push((h - 1) * w + x);
    }
    for y in 0..h {
        stack.push(y * w);
        stack.push(y * w + w - 1);
    }
    let mut hit = 0usize;
    let mut seen = vec![false; w * h];
    while let Some(i) = stack.pop() {
        if i >= w * h || seen[i] {
            continue;
        }
        seen[i] = true;
        let off = i * 4;
        if !near_white(&px[off..off + 4]) {
            continue;
        }
        px[off + 3] = 0; // 透明
        hit += 1;
        let x = i % w;
        let y = i / w;
        if x > 0 { stack.push(i - 1) }
        if x + 1 < w { stack.push(i + 1) }
        if y > 0 { stack.push(i - w) }
        if y + 1 < h { stack.push(i + w) }
    }
    // 白底占比太小说明本来就是透明图标，别折腾（重新编码也有损）
    if hit * 100 < w * h * 3 {
        return None;
    }

    let mut out = Vec::with_capacity(buf.len());
    {
        let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(&px).ok()?;
    }
    Some(out)
}

/// aapt 报的 application-icon 有时指向 XML 资源（自适应图标、着色 drawable），不是位图；
/// 位图里也可能是 WebP / JPEG 顶着 .png 的名字（浏览器能直接显示，所以都放行）
fn looks_like_image(buf: &[u8]) -> bool {
    (buf.len() > 12 && buf.starts_with(b"\x89PNG\r\n\x1a\n"))
        || (buf.len() > 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WEBP")
        || (buf.len() > 4 && buf.starts_with(&[0xFF, 0xD8, 0xFF]))
        || (buf.len() > 6 && (buf.starts_with(b"GIF87a") || buf.starts_with(b"GIF89a")))
        || (buf.len() > 4 && buf.starts_with(b"BM"))
}

/// 写图标缓存：PNG 顺手去白底，其它位图原样存
fn save_icon(dir: &Path, pkg: &str, vc: &str, buf: &[u8]) -> Option<String> {
    if !looks_like_image(buf) {
        return None;
    }
    let name = format!("{}@{}@{}.png", pkg, if vc.is_empty() { "0" } else { vc }, ICON_REV);
    let data = strip_white_bg(buf).unwrap_or_else(|| buf.to_vec());
    if std::fs::write(dir.join(&name), data).is_err() {
        return None;
    }
    // 清掉旧版本同名（不带 @2 的）缓存，别让 app-cache 里越堆越多
    let _ = std::fs::remove_file(dir.join(format!("{}@{}.png", pkg, if vc.is_empty() { "0" } else { vc })));
    Some(name)
}

/// 整张名字缓存表：pkg → { label, icon, vc }（图标给绝对路径，渲染层自己转 asset URL）
pub fn names_cache() -> Map<String, Value> {
    let idx = load_index();
    let mut out = Map::new();
    for (pkg, v) in idx.iter() {
        let hit = cache_get(pkg, "");
        let label = hit
            .as_ref()
            .map(|h| h.label.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| v.get("label").and_then(|x| x.as_str()).map(|s| s.to_string()))
            .unwrap_or_default();
        let icon = hit.map(|h| h.icon).unwrap_or_default();
        let vc = v.get("vc").cloned().unwrap_or_else(|| serde_json::json!(0));
        out.insert(
            pkg.clone(),
            serde_json::json!({"label": label, "icon": icon, "vc": vc}),
        );
    }
    out
}
