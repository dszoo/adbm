//! adbm-core —— ADB 手机管家的全部业务逻辑（不依赖任何 GUI 框架，可单独做单元测试）

pub mod adb;
pub mod appmeta;
pub mod emulator;
pub mod paths;
pub mod runner;
pub mod scrcpy;
pub mod sdk_repo;
pub mod store;
pub mod toolchain;
pub mod transfer;
pub mod update;

use std::path::PathBuf;

/// 随包资源目录（platform-tools / aapt2 / scrcpy / device-profiles.json）
pub fn bundled_dir() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("ADBM_RESOURCES") {
        let p = PathBuf::from(v);
        if p.exists() {
            return Some(p);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.to_path_buf();
    for cand in [dir.join("resources"), dir.join("..").join("resources"), dir.join("..").join("..").join("resources")] {
        if cand.exists() {
            return Some(cand);
        }
    }
    None
}

pub type Res<T> = Result<T, String>;

#[macro_export]
macro_rules! rerr {
    ($($arg:tt)*) => { Err(format!($($arg)*)) };
}

/// 统一的 IPC 返回信封：与旧 Electron 版保持一致，渲染层不用改判断逻辑
#[derive(serde::Serialize)]
pub struct Env<T> {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn ok<T: serde::Serialize>(data: T) -> Env<T> {
    Env { ok: true, data: Some(data), error: None }
}

pub fn fail<T: serde::Serialize>(error: impl Into<String>) -> Env<T> {
    Env { ok: false, data: None, error: Some(error.into()) }
}

/// 把 `Res<T>` 转成信封；`T` 需要可序列化
pub fn wrap<T: serde::Serialize>(r: crate::Res<T>) -> Env<T> {
    match r {
        Ok(v) => ok(v),
        Err(e) => fail(e),
    }
}
