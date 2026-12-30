//! 单文件便携版启动器。
//!
//! 双击后：把内嵌载荷（ADB手机管家.exe + WebView2Loader.dll + resources\）解包到
//! `%LOCALAPPDATA%\ADB 手机管家\portable\<载荷哈希>\`（只解一次，载荷变了哈希就变、自动重解），
//! 然后拉起里面的主程序并退出。旧哈希目录在拉起后尽力清理。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const PAYLOAD: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.bin"));
const HASH: &str = include_str!(concat!(env!("OUT_DIR"), "/hash.txt"));
const MAGIC: &[u8; 8] = b"ADBMPORT";
const INNER_EXE: &str = "ADB手机管家.exe";

fn main() {
    if let Err(e) = run() {
        alert("ADB 手机管家", &format!("启动失败：{e}"));
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let root = portable_root()?;
    let dir = root.join(HASH.trim());
    let exe = dir.join(INNER_EXE);

    if !exe.is_file() {
        extract(&root, &dir)?;
    }

    let mut cmd = Command::new(&exe);
    // 不要把工作目录设成解压目录：主程序拉起的 adb server 是常驻进程且继承工作目录，
    // 会把整个解压目录一直锁住（旧版本目录清不掉、用户也删不掉）。
    let cwd = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    cmd.args(std::env::args_os().skip(1))
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("拉起主程序失败（{}）：{e}", exe.display()))?;

    sweep_old(&root, HASH.trim());
    Ok(())
}

fn portable_root() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("TEMP").map(PathBuf::from))
        .ok_or_else(|| "找不到 LOCALAPPDATA / TEMP".to_string())?;
    Ok(base.join("ADB 手机管家").join("portable"))
}

struct Entry<'a> {
    name: String,
    data: &'a [u8],
}

fn parse() -> Result<Vec<Entry<'static>>, String> {
    let p: &'static [u8] = PAYLOAD;
    if p.len() < 12 || &p[..8] != MAGIC {
        return Err("内嵌载荷为空或损坏（这份 exe 不是用 build.ps1 -Mode release -Zip 打出来的完整便携版）".into());
    }
    let count = u32::from_le_bytes([p[8], p[9], p[10], p[11]]) as usize;
    let mut off = 12usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if off + 2 > p.len() {
            return Err("内嵌载荷损坏（文件名长度）".into());
        }
        let nl = u16::from_le_bytes([p[off], p[off + 1]]) as usize;
        off += 2;
        if off + nl + 8 > p.len() {
            return Err("内嵌载荷损坏（文件名）".into());
        }
        let name = std::str::from_utf8(&p[off..off + nl]).map_err(|_| "内嵌载荷损坏（文件名解码）".to_string())?.to_string();
        off += nl;
        let size = u64::from_le_bytes(p[off..off + 8].try_into().unwrap()) as usize;
        off += 8;
        if off + size > p.len() {
            return Err("内嵌载荷损坏（文件内容）".into());
        }
        out.push(Entry { name, data: &p[off..off + size] });
        off += size;
    }
    for e in &out {
        if e.name.starts_with('/') || e.name.contains("..") || e.name.contains(':') || e.name.contains('\\') {
            return Err(format!("内嵌载荷含非法路径：{}", e.name));
        }
    }
    Ok(out)
}

fn extract(root: &Path, dir: &Path) -> Result<(), String> {
    let entries = parse()?;
    if entries.is_empty() {
        return Err("内嵌载荷为空".into());
    }
    fs::create_dir_all(root).map_err(|e| format!("创建 {} 失败：{e}", root.display()))?;
    let tmp = root.join(format!(".tmp-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| format!("创建临时目录失败：{e}"))?;

    let res = write_all(&tmp, &entries);
    if let Err(e) = res {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }

    match fs::rename(&tmp, dir) {
        Ok(()) => Ok(()),
        Err(first) => {
            // 另一个实例刚好解完了
            if dir.join(INNER_EXE).is_file() {
                let _ = fs::remove_dir_all(&tmp);
                return Ok(());
            }
            // 目标位置可能有上次中断留下的空壳目录：清掉再试
            if dir.exists() {
                let _ = fs::remove_dir_all(dir);
                if fs::rename(&tmp, dir).is_ok() {
                    return Ok(());
                }
            }
            // 目标目录被别的进程占用、没法整体改名：退而直接写进去
            let _ = fs::remove_dir_all(&tmp);
            write_all(dir, &entries)?;
            if dir.join(INNER_EXE).is_file() {
                return Ok(());
            }
            Err(format!("落位 {} 失败：{first}", dir.display()))
        }
    }
}

fn write_all(tmp: &Path, entries: &[Entry<'_>]) -> Result<(), String> {
    for e in entries {
        let path = tmp.join(&e.name);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| format!("创建目录 {} 失败：{err}", parent.display()))?;
        }
        let f = fs::File::create(&path).map_err(|err| format!("创建 {} 失败：{err}", path.display()))?;
        let mut w = BufWriter::new(f);
        w.write_all(e.data).map_err(|err| format!("写入 {} 失败：{err}", path.display()))?;
        w.flush().map_err(|err| format!("刷新 {} 失败：{err}", path.display()))?;
    }
    Ok(())
}

/// 只清理本启动器自己的 16 位十六进制哈希目录，其它文件一概不碰
fn sweep_old(root: &Path, keep: &str) {
    let Ok(rd) = fs::read_dir(root) else { return };
    for ent in rd.flatten() {
        let name = ent.file_name();
        let Some(name) = name.to_str() else { continue };
        if name == keep || name.starts_with('.') {
            continue;
        }
        if name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit()) && ent.path().is_dir() {
            let _ = fs::remove_dir_all(ent.path());
        }
    }
}

#[cfg(windows)]
fn alert(title: &str, msg: &str) {
    use std::ffi::c_void;
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    let t: Vec<u16> = msg.encode_utf16().chain(std::iter::once(0)).collect();
    let c: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), t.as_ptr(), c.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn alert(_title: &str, _msg: &str) {}
