//! Rust 实现的 scrcpy 电脑端客户端核心。
//!
//! 设备端仍使用随包的 `scrcpy-server`（Java），这里负责：
//! - 通过 adb.exe 启动 server / reverse tunnel / 握手
//! - 解析 5.1 视频流与 12 字节帧头
//! - 通过随包 FFmpeg DLL 软解 H.264（YUV420P）
//! - 控制消息编码（触摸/键盘/文本/滚轮/息屏）
//!
//! 不依赖 Tauri 或 Windows UI，便于单测；窗口渲染和输入由 adbm-app 负责。

pub mod decode;
pub mod input;
pub mod protocol;
pub mod session;

pub const SCRCPY_VERSION: &str = "5.1";
