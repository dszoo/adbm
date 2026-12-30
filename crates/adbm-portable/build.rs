//! 把 target\portable（ADB手机管家.exe + WebView2Loader.dll + resources\）打成一份不压缩的载荷
//! 嵌进启动器 exe，运行时由 main.rs 解包到 %LOCALAPPDATA%\ADB 手机管家\portable\<hash>\。
//!
//! 载荷格式（全小端）：
//!   magic  8B  "ADBMPORT"
//!   count  u32 文件数
//!   每项： u16 路径长度(字节) + 路径(UTF-8，'/') + u64 大小 + 内容
//!
//! 暂存目录由环境变量 ADBM_PORTABLE_STAGE 指定，缺省为 <仓库根>\target\portable。

use std::fs;
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"ADBMPORT";

fn main() {
    println!("cargo:rerun-if-env-changed=ADBM_PORTABLE_STAGE");
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let stage = std::env::var_os("ADBM_PORTABLE_STAGE")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("..").join("..").join("target").join("portable"));
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    if stage.is_dir() {
        println!("cargo:rerun-if-changed={}", stage.display());
        walk(&stage, &stage, &mut files);
    } else {
        println!(
            "cargo:warning=便携暂存目录不存在：{}（只做类型检查时会生成空载荷，打单文件便携版前先跑 build.ps1 -Mode release -Zip）",
            stage.display()
        );
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut payload: Vec<u8> = Vec::with_capacity(40 * 1024 * 1024);
    payload.extend_from_slice(MAGIC);
    payload.extend_from_slice(&(files.len() as u32).to_le_bytes());
    for (rel, abs) in &files {
        let data = fs::read(abs).unwrap_or_else(|e| panic!("读取 {} 失败：{}", abs.display(), e));
        let name = rel.as_bytes();
        assert!(name.len() <= u16::MAX as usize, "路径过长：{rel}");
        payload.extend_from_slice(&(name.len() as u16).to_le_bytes());
        payload.extend_from_slice(name);
        payload.extend_from_slice(&(data.len() as u64).to_le_bytes());
        payload.extend_from_slice(&data);
    }

    let hash = fnv1a64(&payload);
    let hash_file = out_dir.join("hash.txt");
    fs::write(out_dir.join("payload.bin"), &payload).expect("写 payload.bin 失败");
    fs::write(&hash_file, format!("{hash:016x}")).expect("写 hash.txt 失败");

    embed_icon();
}

/// 给启动器 exe 塞图标与版本信息（不塞的话资源管理器里是默认的空白程序图标）
fn embed_icon() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let icon = manifest.join("..").join("adbm-app").join("icons").join("icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    let mut res = winresource::WindowsResource::new();
    res.set_icon(icon.to_str().expect("icon.ico 路径含非法字符"));
    res.set("ProductName", "ADB 手机管家");
    res.set("FileDescription", "ADB 手机管家");
    res.set("OriginalFilename", "adbm-portable.exe");
    res.set("FileVersion", env!("CARGO_PKG_VERSION"));
    res.set("ProductVersion", env!("CARGO_PKG_VERSION"));
    res.compile().expect("嵌入 exe 图标资源失败（需要 MinGW 的 windres 在 PATH 里）");
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let rd = match fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => return,
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            println!("cargo:rerun-if-changed={}", p.display());
            walk(root, &p, out);
        } else if p.is_file() {
            println!("cargo:rerun-if-changed={}", p.display());
            let rel = p.strip_prefix(root).unwrap_or(&p);
            let name = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            out.push((name, p));
        }
    }
}

fn fnv1a64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}
