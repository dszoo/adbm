//! scrcpy 会话：启动设备端 server、建立 reverse tunnel、握手、解码线程与控制发送。

use crate::decode::Decoder;
use crate::protocol::{
    self, CLIPBOARD_TEXT_MAX_LEN, CODEC_ID_H264, PACKET_HEADER_SIZE, POINTER_ID_GENERIC_FINGER,
};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEVICE_SERVER_PATH: &str = "/data/local/tmp/scrcpy-server.jar";

#[derive(Debug, Clone)]
pub struct StartOptions {
    pub max_size: u32,
    pub max_fps: u32,
    pub bit_rate: u32,
    pub turn_screen_off: bool,
}

impl Default for StartOptions {
    fn default() -> Self {
        StartOptions {
            max_size: 0,
            max_fps: 60,
            bit_rate: 8_000_000,
            turn_screen_off: false,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SessionStats {
    pub pid: u32,
    pub fps: f64,
    pub width: u32,
    pub height: u32,
    pub alive: bool,
    pub error: String,
    pub device_name: String,
}

type NotifyCb = Arc<dyn Fn() + Send + Sync>;

/// 已转换好的 BGRA 显示帧：转换在解码线程完成，GUI 线程只负责贴图。
#[derive(Clone)]
pub struct BgraFrame {
    pub width: usize,
    pub height: usize,
    pub pts_us: u64,
    pub data: Vec<u8>,
}

/// 窗口线程复制最新 BGRA 帧后拿到的帧信息（用于呈现节奏，不长期持有共享锁）。
#[derive(Debug, Clone, Copy)]
pub struct FrameSnapshot {
    pub seq: u64,
    pub width: usize,
    pub height: usize,
    pub pts_us: u64,
}

struct Shared {
    bgra: Mutex<Option<BgraFrame>>,
    seq: AtomicU64,
    width: AtomicU32,
    height: AtomicU32,
    alive: AtomicBool,
    error: Mutex<String>,
    log: Arc<Mutex<String>>,
    notify: Mutex<Option<NotifyCb>>,
    start: Instant,
    last_frame_ms: AtomicU64,
    fps_window_start_ms: AtomicU64,
    fps_window_count: AtomicU32,
    fps_x100: AtomicU32,
    device_name: Mutex<String>,
}

impl Shared {
    fn set_error(&self, msg: impl Into<String>) {
        let msg = msg.into();
        let mut e = self.error.lock().unwrap();
        if e.is_empty() {
            *e = msg;
        }
    }
    fn notify(&self) {
        let cb = self.notify.lock().unwrap().clone();
        if let Some(cb) = cb {
            cb();
        }
    }
    fn now_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
    /// 发布一帧到共享槽，并返回上一帧占用的 BGRA 缓冲区供下一帧复用。
    ///
    /// 窗口线程只在自己的锁内做一次 memcpy，不长期持有 `Arc`，因此这里可以稳定地
    /// 双缓冲互换，不再每帧分配/清零约 1.9 MB 的 BGRA Vec。
    fn set_frame(&self, width: usize, height: usize, pts_us: u64, data: Vec<u8>) -> Vec<u8> {
        let w = width as u32;
        let h = height as u32;
        let now = self.now_ms();
        let next = BgraFrame {
            width,
            height,
            pts_us,
            data,
        };
        let old = {
            let mut slot = self.bgra.lock().unwrap();
            let old = slot.replace(next);
            self.width.store(w, Ordering::Relaxed);
            self.height.store(h, Ordering::Relaxed);
            self.last_frame_ms.store(now, Ordering::Relaxed);
            // seq 与槽位一起更新，保证 copy_latest_bgra 拿到的 seq 与帧内容一致。
            self.seq.fetch_add(1, Ordering::Release);
            old
        };
        let ws = self.fps_window_start_ms.load(Ordering::Relaxed);
        if ws == 0 {
            // 第一帧只作为 FPS 统计窗口起点，避免把手握手/等待时间算进帧率误报“帧率过低”。
            self.fps_window_start_ms.store(now.max(1), Ordering::Relaxed);
            self.fps_window_count.store(1, Ordering::Relaxed);
        } else {
            let n = self.fps_window_count.fetch_add(1, Ordering::Relaxed) + 1;
            if now.saturating_sub(ws) >= 1000 {
                let elapsed = now.saturating_sub(ws).max(1) as f64 / 1000.0;
                let fps = n as f64 / elapsed;
                self.fps_x100.store((fps * 100.0) as u32, Ordering::Relaxed);
                self.fps_window_start_ms.store(now, Ordering::Relaxed);
                self.fps_window_count.store(0, Ordering::Relaxed);
            }
        }
        self.notify();
        match old {
            Some(bf) => bf.data,
            None => Vec::new(),
        }
    }
}

pub struct Session {
    adb_path: PathBuf,
    serial: String,
    scid: u32,
    socket_name: String,
    pid: u32,
    control: Mutex<TcpStream>,
    video: TcpStream,
    child: Mutex<Option<Child>>,
    shared: Arc<Shared>,
    stopped: AtomicBool,
    decode_handle: Mutex<Option<JoinHandle<()>>>,
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn run_adb(adb_path: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new(adb_path);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("启动 adb 失败：{}", e))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("adb 命令超时（{}ms）", timeout.as_millis()));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("等待 adb 失败：{}", e)),
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if out.status.success() {
        Ok(text.trim().to_string())
    } else {
        Err(format!("adb {} 失败：{}", args.join(" "), text.trim()))
    }
}

fn adb_spawn(adb_path: &Path, args: &[String]) -> Result<Child, String> {
    let mut cmd = Command::new(adb_path);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    no_window(&mut cmd);
    cmd.spawn().map_err(|e| format!("启动 adb shell 失败：{}", e))
}

pub fn encode_server_args(scid: u32, opts: &StartOptions) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-s".into(),
        String::new(), // caller fills serial
        "shell".into(),
        format!("CLASSPATH={}", DEVICE_SERVER_PATH),
        "app_process".into(),
        "/".into(),
        "com.genymobile.scrcpy.Server".into(),
        crate::SCRCPY_VERSION.to_string(),
        format!("scid={:08x}", scid),
        "log_level=info".into(),
        "audio=false".into(),
        "video_codec=h264".into(),
        "clipboard_autosync=false".into(),
    ];
    if opts.bit_rate > 0 {
        args.push(format!("video_bit_rate={}", opts.bit_rate));
    }
    if opts.max_size > 0 {
        args.push(format!("max_size={}", opts.max_size));
    }
    if opts.max_fps > 0 {
        args.push(format!("max_fps={}", opts.max_fps));
    }
    args
}

impl Session {
    pub fn start(
        adb_path: &Path,
        serial: &str,
        server_jar: &Path,
        ffmpeg_dir: &Path,
        opts: &StartOptions,
    ) -> Result<Arc<Session>, String> {
        if serial.trim().is_empty() {
            return Err("设备序列号为空".into());
        }
        if !server_jar.is_file() {
            return Err(format!("缺少 scrcpy-server：{}", server_jar.display()));
        }
        let adb_str = adb_path.to_string_lossy().to_string();
        let serial_owned = serial.to_string();

        // 1. 随机 SCID + 本地监听端口
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(1);
        let mut scid = (nanos & 0x7fff_ffff) as u32;
        if scid == 0 {
            scid = 1;
        }
        let socket_name = format!("scrcpy_{:08x}", scid);
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("绑定本地端口失败：{}", e))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let reverse_remote = format!("localabstract:{}", socket_name);

        // 2. push server
        let server_str = server_jar.to_string_lossy().to_string();
        run_adb(
            adb_path,
            &["-s", &serial_owned, "push", &server_str, DEVICE_SERVER_PATH],
            Duration::from_secs(25),
        )
        .map_err(|e| format!("推送 scrcpy-server 失败：{}", e))?;

        // 3. adb reverse localabstract:<name> tcp:<port>
        let reverse_local = format!("tcp:{}", port);
        if let Err(e) = run_adb(
            adb_path,
            &["-s", &serial_owned, "reverse", &reverse_remote, &reverse_local],
            Duration::from_secs(10),
        ) {
            return Err(format!("建立 reverse tunnel 失败：{}", e));
        }

        // 4. 启动 server
        let mut args = encode_server_args(scid, opts);
        args[1] = serial_owned.clone();
        let mut child = match adb_spawn(adb_path, &args) {
            Ok(c) => c,
            Err(e) => {
                let _ = run_adb(adb_path, &["-s", &serial_owned, "reverse", "--remove", &reverse_remote], Duration::from_secs(5));
                return Err(e);
            }
        };
        let pid = child.id();
        let log_buf = Arc::new(Mutex::new(String::new()));
        if let Some(out) = child.stdout.take() {
            spawn_log_reader(out, log_buf.clone());
        }
        if let Some(err) = child.stderr.take() {
            spawn_log_reader(err, log_buf.clone());
        }

        // 5. 等待 server 连接 video / control（audio=false）
        let deadline = Instant::now() + Duration::from_secs(12);
        let accept_one = |what: &str, child: &mut Child| -> Result<TcpStream, String> {
            loop {
                match listener.accept() {
                    Ok((s, _)) => {
                        // Windows 上 accept 出来的 socket 会继承 listener 的非阻塞模式，必须显式恢复阻塞。
                        let _ = s.set_nonblocking(false);
                        return Ok(s);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        if let Ok(Some(st)) = child.try_wait() {
                            let log = log_buf.lock().unwrap().clone();
                            return Err(format!(
                                "scrcpy server 提前退出（{}），{}",
                                st.code().map(|c| c.to_string()).unwrap_or_else(|| "?".into()),
                                tail(&log)
                            ));
                        }
                        if Instant::now() >= deadline {
                            let log = log_buf.lock().unwrap().clone();
                            return Err(format!("等待 scrcpy server {} 连接超时：{}", what, tail(&log)));
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(e) => return Err(format!("accept 失败：{}", e)),
                }
            }
        };

        let video_result = accept_one("video", &mut child);
        let mut video = match video_result {
            Ok(s) => s,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = run_adb(adb_path, &["-s", &serial_owned, "reverse", "--remove", &reverse_remote], Duration::from_secs(5));
                return Err(e);
            }
        };
        let control = match accept_one("control", &mut child) {
            Ok(s) => s,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = run_adb(adb_path, &["-s", &serial_owned, "reverse", "--remove", &reverse_remote], Duration::from_secs(5));
                return Err(e);
            }
        };
        let _ = control.set_nodelay(true);
        let _ = run_adb(adb_path, &["-s", &serial_owned, "reverse", "--remove", &reverse_remote], Duration::from_secs(5));

        // 6. 握手：64 字节设备名 + 4 字节 codec id
        let _ = video.set_read_timeout(Some(Duration::from_secs(8)));
        let mut name_buf = [0u8; 64];
        let mut codec_buf = [0u8; 4];
        let hs = video
            .read_exact(&mut name_buf)
            .and_then(|_| video.read_exact(&mut codec_buf));
        if let Err(e) = hs {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("scrcpy 握手失败：{} {}", e, tail(&log_buf.lock().unwrap())));
        }
        let codec = u32::from_be_bytes(codec_buf);
        if codec != CODEC_ID_H264 {
            let _ = child.kill();
            let _ = child.wait();
            let msg = match codec {
                0 => "设备端禁用了视频流".to_string(),
                1 => "设备端视频配置错误（编码器初始化失败）".to_string(),
                _ => format!("不支持的视频编码：0x{:08x}", codec),
            };
            return Err(msg);
        }
        let device_name = String::from_utf8_lossy(&name_buf)
            .trim_end_matches('\0')
            .to_string();
        let _ = video.set_read_timeout(None);

        // 7. 加载 FFmpeg 解码器（失败则立即清理）
        let decoder = match Decoder::new(ffmpeg_dir) {
            Ok(d) => d,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };

        let shared = Arc::new(Shared {
            bgra: Mutex::new(None),
            seq: AtomicU64::new(0),
            width: AtomicU32::new(0),
            height: AtomicU32::new(0),
            alive: AtomicBool::new(true),
            error: Mutex::new(String::new()),
            log: log_buf,
            notify: Mutex::new(None),
            start: Instant::now(),
            last_frame_ms: AtomicU64::new(0),
            fps_window_start_ms: AtomicU64::new(0),
            fps_window_count: AtomicU32::new(0),
            fps_x100: AtomicU32::new(0),
            device_name: Mutex::new(device_name),
        });

        let video_thread = video.try_clone().map_err(|e| e.to_string())?;
        let shared2 = shared.clone();
        let decode_handle = std::thread::spawn(move || {
            decode_loop(video_thread, decoder, shared2);
        });

        let session = Arc::new(Session {
            adb_path: adb_path.to_path_buf(),
            serial: serial_owned,
            scid,
            socket_name,
            pid,
            control: Mutex::new(control),
            video,
            child: Mutex::new(Some(child)),
            shared,
            stopped: AtomicBool::new(false),
            decode_handle: Mutex::new(Some(decode_handle)),
        });
        if opts.turn_screen_off {
            let _ = session.send_display_power(false);
        }
        let _ = adb_str;
        let _ = session.scid;
        let _ = session.socket_name.clone();
        Ok(session)
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn set_frame_notify(&self, cb: NotifyCb) {
        let mut n = self.shared.notify.lock().unwrap();
        *n = Some(cb);
        drop(n);
        self.shared.notify();
    }

    pub fn stats(&self) -> SessionStats {
        let now = self.shared.now_ms();
        let last = self.shared.last_frame_ms.load(Ordering::Relaxed);
        let fps = if last == 0 || now.saturating_sub(last) > 1500 {
            0.0
        } else {
            self.shared.fps_x100.load(Ordering::Relaxed) as f64 / 100.0
        };
        SessionStats {
            pid: self.pid,
            fps,
            width: self.shared.width.load(Ordering::Relaxed),
            height: self.shared.height.load(Ordering::Relaxed),
            alive: self.shared.alive.load(Ordering::Relaxed) && !self.stopped.load(Ordering::Relaxed),
            error: self.shared.error.lock().unwrap().clone(),
            device_name: self.shared.device_name.lock().unwrap().clone(),
        }
    }

    pub fn frame_seq(&self) -> u64 {
        self.shared.seq.load(Ordering::Acquire)
    }

    /// 复制最新 BGRA 帧到调用方自己的缓冲区，返回帧信息；不做每帧堆分配。
    pub fn copy_latest_bgra(&self, out: &mut Vec<u8>) -> Option<FrameSnapshot> {
        let slot = self.shared.bgra.lock().unwrap();
        let f = slot.as_ref()?;
        let needed = f.width.checked_mul(f.height)?.checked_mul(4)?;
        if f.data.len() < needed {
            return None;
        }
        if out.len() != needed {
            out.resize(needed, 0);
        }
        out.copy_from_slice(&f.data[..needed]);
        let seq = self.shared.seq.load(Ordering::Acquire);
        Some(FrameSnapshot {
            seq,
            width: f.width,
            height: f.height,
            pts_us: f.pts_us,
        })
    }

    /// 最新帧的轻量元信息，供窗口线程判断是否到了 PTS 呈现时刻。
    pub fn frame_meta(&self) -> Option<(u64, u64)> {
        let slot = self.shared.bgra.lock().unwrap();
        let f = slot.as_ref()?;
        let seq = self.shared.seq.load(Ordering::Acquire);
        Some((seq, f.pts_us))
    }

    /// 供测试/诊断读取完整 BGRA 帧。
    pub fn latest_bgra(&self) -> Option<BgraFrame> {
        self.shared.bgra.lock().unwrap().clone()
    }

    pub fn log_tail(&self) -> String {
        tail(&self.shared.log.lock().unwrap())
    }

    fn send(&self, bytes: &[u8]) -> Result<(), String> {
        let mut s = self.control.lock().map_err(|_| "control 锁异常".to_string())?;
        s.write_all(bytes).map_err(|e| format!("控制通道写入失败：{}", e))?;
        s.flush().map_err(|e| format!("控制通道 flush 失败：{}", e))
    }

    pub fn send_keycode(&self, action: u8, keycode: u32, metastate: u32) -> Result<(), String> {
        self.send(&protocol::encode_keycode(action, keycode, 0, metastate))
    }

    pub fn send_text(&self, text: &str) -> Result<(), String> {
        // 长文本按 300 字节切成多段发送
        let mut rest = text;
        while !rest.is_empty() {
            let piece = protocol::utf8_truncate(rest, protocol::INJECT_TEXT_MAX_LEN);
            if piece.is_empty() {
                break;
            }
            self.send(&protocol::encode_text(piece))?;
            rest = &rest[piece.len()..];
        }
        Ok(())
    }

    pub fn send_touch(
        &self,
        action: u8,
        x: i32,
        y: i32,
        screen_w: u16,
        screen_h: u16,
        pressure: f32,
    ) -> Result<(), String> {
        self.send(&protocol::encode_touch(
            action,
            POINTER_ID_GENERIC_FINGER,
            x,
            y,
            screen_w,
            screen_h,
            pressure,
        ))
    }

    pub fn send_scroll(
        &self,
        x: i32,
        y: i32,
        screen_w: u16,
        screen_h: u16,
        hscroll: f32,
        vscroll: f32,
    ) -> Result<(), String> {
        self.send(&protocol::encode_scroll(
            x, y, screen_w, screen_h, hscroll, vscroll,
        ))
    }

    pub fn send_display_power(&self, on: bool) -> Result<(), String> {
        self.send(&protocol::encode_display_power(on))
    }

    pub fn send_back_or_screen_on(&self, action: u8) -> Result<(), String> {
        self.send(&protocol::encode_back_or_screen_on(action))
    }

    pub fn send_clipboard(&self, sequence: u64, paste: bool, text: &str) -> Result<(), String> {
        if text.len() > CLIPBOARD_TEXT_MAX_LEN {
            return Err("剪贴板内容过长".into());
        }
        self.send(&protocol::encode_set_clipboard(sequence, paste, text))
    }

    pub fn send_rotate(&self) -> Result<(), String> {
        self.send(&protocol::encode_rotate_device())
    }

    /// 停止会话：关 socket、结束设备端 server、移除 reverse，并等待解码线程退出。
    pub fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.video.shutdown(std::net::Shutdown::Both);
        if let Ok(c) = self.control.lock() {
            let _ = c.shutdown(std::net::Shutdown::Both);
        }
        if let Ok(mut c) = self.child.lock() {
            if let Some(mut child) = c.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut h) = self.decode_handle.lock() {
            if let Some(handle) = h.take() {
                let _ = handle.join();
            }
        }
        let remote = format!("localabstract:{}", self.socket_name);
        let _ = run_adb(
            &self.adb_path,
            &["-s", &self.serial, "reverse", "--remove", &remote],
            Duration::from_secs(5),
        );
        self.shared.alive.store(false, Ordering::SeqCst);
        self.shared.notify();
        let _ = self.scid;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

fn tail(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let start = chars.len().saturating_sub(2000);
    chars[start..].iter().collect::<String>().replace('\n', " | ")
}

fn spawn_log_reader<R: Read + Send + 'static>(mut r: R, buf: Arc<Mutex<String>>) {
    std::thread::spawn(move || {
        let mut tmp = [0u8; 2048];
        loop {
            match r.read(&mut tmp) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut s) = buf.lock() {
                        s.push_str(&String::from_utf8_lossy(&tmp[..n]));
                        if s.len() > 8192 {
                            let cut = s.len() - 8192;
                            let mut c = cut;
                            while c < s.len() && !s.is_char_boundary(c) {
                                c += 1;
                            }
                            *s = s[c..].to_string();
                        }
                    }
                }
            }
        }
    });
}

fn decode_loop(mut stream: TcpStream, mut decoder: Decoder, shared: Arc<Shared>) {
    let mut header = [0u8; PACKET_HEADER_SIZE];
    let mut config_packet: Option<Vec<u8>> = None;
    let mut bgra_scratch: Vec<u8> = Vec::new();
    // 解码线程只负责全速收包、解码、转换并发布最新帧；按 PTS 控制显示节奏的
    // 工作交给窗口线程，绝不在读流线程里 sleep，避免背压把收包/解码一起卡住。
    let result: Result<(), String> = (|| loop {
        stream
            .read_exact(&mut header)
            .map_err(|e| format!("视频流读取失败：{}", e))?;
        match protocol::parse_video_header(&header)? {
            protocol::VideoHeader::Session { width, height, .. } => {
                shared.width.store(width, Ordering::Relaxed);
                shared.height.store(height, Ordering::Relaxed);
                shared.notify();
            }
            protocol::VideoHeader::Media { pts, config, keyframe, len } => {
                let mut data = vec![0u8; len as usize];
                stream
                    .read_exact(&mut data)
                    .map_err(|e| format!("视频包读取失败（{} 字节）：{}", len, e))?;
                if config {
                    // scrcpy 5.1 的 H.264 码流里 SPS/PPS 是独立 config 包，
                    // 需要缓存并前置拼接到下一个关键帧（与 scrcpy packet_merger.c 一致）。
                    config_packet = Some(data);
                    continue;
                }
                let payload = if keyframe && config_packet.is_some() {
                    let mut merged =
                        Vec::with_capacity(config_packet.as_ref().unwrap().len() + data.len());
                    merged.extend_from_slice(config_packet.as_ref().unwrap());
                    merged.extend_from_slice(&data);
                    merged
                } else {
                    data
                };
                bgra_scratch = decoder.decode_into_bgra(
                    &payload,
                    pts,
                    keyframe,
                    bgra_scratch,
                    |data, width, height, pts_us| {
                        shared.set_frame(width, height, pts_us, data)
                    },
                )?;
            }
        }
    })();
    if let Err(e) = result {
        shared.set_error(e);
    }
    shared.alive.store(false, Ordering::SeqCst);
    shared.notify();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_args_contain_required_options() {
        let opts = StartOptions {
            max_size: 1024,
            max_fps: 60,
            bit_rate: 4_000_000,
            turn_screen_off: false,
        };
        let args = encode_server_args(0x1a2b3c4d, &opts);
        let joined = args.join(" ");
        assert!(joined.contains("com.genymobile.scrcpy.Server 5.1"));
        assert!(joined.contains("scid=1a2b3c4d"));
        assert!(joined.contains("audio=false"));
        assert!(joined.contains("video_codec=h264"));
        assert!(joined.contains("clipboard_autosync=false"));
        assert!(joined.contains("max_size=1024"));
        assert!(joined.contains("max_fps=60"));
        assert!(joined.contains("video_bit_rate=4000000"));
        assert!(joined.contains("CLASSPATH=/data/local/tmp/scrcpy-server.jar"));
    }

    #[test]
    fn input_helpers_are_reachable() {
        // 确认 crate 级接口存在，便于应用层引用
        let _ = crate::input::map_vk(crate::input::VK_RETURN);
    }

    #[test]
    #[ignore]
    fn live_device_streams_and_decodes() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let adb = root.join("resources/platform-tools/adb.exe");
        let server = root.join("resources/scrcpy/scrcpy-server");
        let ffdir = root.join("resources/scrcpy");
        let serial = std::env::var("ADBM_TEST_SERIAL").unwrap_or_else(|_| "emulator-5554".into());
        let opts = StartOptions {
            max_size: 800,
            max_fps: 30,
            bit_rate: 2_000_000,
            turn_screen_off: false,
        };
        let session = Session::start(&adb, &serial, &server, &ffdir, &opts).expect("启动会话");
        let deadline = Instant::now() + Duration::from_secs(20);
        while session.frame_seq() == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        let st = session.stats();
        assert!(
            session.frame_seq() > 0,
            "未收到解码帧：{} / log={}",
            st.error,
            session.log_tail()
        );
        assert!(st.width > 0 && st.height > 0, "帧尺寸异常");
        let frame = session.latest_bgra().expect("有最新帧");
        assert_eq!(frame.width, st.width as usize);
        assert_eq!(frame.height, st.height as usize);
        // 写一个 BMP 供人工验收
        let out = std::env::temp_dir().join("adbm-live-frame.bmp");
        let w = frame.width as u32;
        let h = frame.height as u32;
        let row = w * 4;
        let mut bmp = Vec::with_capacity(54 + (row * h) as usize);
        bmp.extend_from_slice(b"BM");
        bmp.extend_from_slice(&(54 + row * h).to_le_bytes());
        bmp.extend_from_slice(&[0u8; 4]);
        bmp.extend_from_slice(&54u32.to_le_bytes());
        bmp.extend_from_slice(&40u32.to_le_bytes());
        bmp.extend_from_slice(&(w as i32).to_le_bytes());
        bmp.extend_from_slice(&(h as i32).to_le_bytes());
        bmp.extend_from_slice(&1u16.to_le_bytes());
        bmp.extend_from_slice(&32u16.to_le_bytes());
        bmp.extend_from_slice(&[0u8; 24]);
        for y in (0..h as usize).rev() {
            bmp.extend_from_slice(&frame.data[y * row as usize..(y + 1) * row as usize]);
        }
        std::fs::write(&out, bmp).expect("写 BMP");
        // 测试一次控制消息：按 HOME
        session.send_keycode(0, 3, 0).expect("发送按键按下");
        std::thread::sleep(Duration::from_millis(120));
        session.send_keycode(1, 3, 0).expect("发送按键抬起");
        println!(
            "live ok: {}x{} fps={} seq={} bmp={}",
            st.width,
            st.height,
            st.fps,
            session.frame_seq(),
            out.display()
        );
        session.stop();
    }
}
