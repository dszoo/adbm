//! 路径约定：与旧版保持一致，老用户的配置/缓存直接可用

use std::path::{Path, PathBuf};

/// 应用配置目录：%APPDATA%\ADB 手机管家
pub fn app_data_dir() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| home_dir().join("AppData").join("Roaming"));
    base.join("ADB 手机管家")
}

pub fn settings_file() -> PathBuf {
    app_data_dir().join("settings.json")
}

pub fn app_cache_dir() -> PathBuf {
    app_data_dir().join("app-cache")
}

pub fn scrcpy_download_dir() -> PathBuf {
    app_data_dir().join("scrcpy")
}

pub fn home_dir() -> PathBuf {
    std::env::var("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("C:\\Users\\Public"))
}

pub fn temp_dir() -> PathBuf {
    std::env::var("TEMP")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
}

/// 截图流单帧落地目录（渲染层按 file:// 取图，不进 IPC）
pub fn mirror_dir() -> PathBuf {
    temp_dir().join("adbtool-mirror")
}

pub fn mirror_frame_path() -> PathBuf {
    mirror_dir().join("adbtool-mirror-frame.png")
}

pub fn downloads_dir() -> PathBuf {
    let p = home_dir().join("Downloads");
    if p.is_dir() {
        p
    } else {
        home_dir()
    }
}

pub fn pictures_dir() -> PathBuf {
    let p = home_dir().join("Pictures");
    if p.is_dir() {
        p
    } else {
        home_dir()
    }
}

/// 录屏 / scrcpy 录像目录：视频
pub fn videos_dir() -> PathBuf {
    let p = home_dir().join("Videos");
    if p.is_dir() {
        p
    } else {
        home_dir()
    }
}

/// 截图保存目录：图片\ADB手机管家
pub fn shot_root() -> PathBuf {
    pictures_dir().join("ADB手机管家")
}

/// 报告 / 导出目录：下载\ADB手机管家-报告
pub fn report_root() -> PathBuf {
    downloads_dir().join("ADB手机管家-报告")
}

pub fn record_root() -> PathBuf {
    downloads_dir().join("ADB手机管家-录屏")
}

pub fn monkey_root() -> PathBuf {
    downloads_dir().join("ADB手机管家-压测")
}

pub fn apk_export_root() -> PathBuf {
    downloads_dir().join("ADB手机管家-APK")
}

pub fn ensure_dir(p: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(p)
}

/// 带时间戳的文件名片段：20261230-153001
pub fn stamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

/// 人类可读大小
pub fn human_size(bytes: u64) -> String {
    if bytes == 0 {
        return "—".into();
    }
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut n = bytes as f64;
    let mut i = 0usize;
    while n >= 1024.0 && i < units.len() - 1 {
        n /= 1024.0;
        i += 1;
    }
    if i == 0 || n >= 100.0 {
        format!("{:.0} {}", n, units[i])
    } else {
        format!("{:.1} {}", n, units[i])
    }
}

/// 单引号包裹，供 adb shell 使用
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
