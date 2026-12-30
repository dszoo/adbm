//! Rust 原生 scrcpy 投屏宿主：自有 Win32 子窗口 + GDI 渲染 + 输入转发。
//!
//! 替换旧 `embed.rs` 的「启动 scrcpy.exe 再 SetParent 外部 SDL 窗口」方案：
//! 窗口、画面、输入都在本进程内，不再依赖 PowerShell 助手或外部窗口时序。

use crate::state::App;
use adbm_scrcpy::input;
use adbm_scrcpy::session::{Session, StartOptions};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, ClientToScreen, CreateCompatibleBitmap, CreateCompatibleDC,
    CreateSolidBrush, DeleteDC, DeleteObject, EndPaint, FillRect, GetDC, InvalidateRect,
    ReleaseDC, ScreenToClient, SelectObject, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS, HBRUSH, HBITMAP, HDC, HGDIOBJ, PAINTSTRUCT, SRCCOPY,
};
#[cfg(windows)]
use windows_sys::Win32::Media::{timeBeginPeriod, timeEndPeriod};
#[cfg(windows)]
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
#[cfg(windows)]
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
#[cfg(windows)]
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, SetFocus};
const WM_APP_FRAME: u32 = WM_APP + 1;
const WM_APP_REPAINT: u32 = WM_APP + 2;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW,
    GetWindowLongPtrW, KillTimer, LoadCursorW, PostMessageW, PostQuitMessage, RegisterClassW,
    SetTimer, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, CREATESTRUCTW,
    GWLP_HWNDPARENT, GWLP_USERDATA, HWND_TOP, IDC_HAND, MSG, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNA, WM_APP, WM_CHAR, WM_CLOSE, WM_DESTROY, WM_ERASEBKGND,
    WM_KEYDOWN, WM_KEYUP, WM_KILLFOCUS, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL,
    WM_NCCREATE, WM_PAINT, WM_SIZE, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_TIMER, WNDCLASSW,
};

#[derive(Clone, Copy)]
struct RectState {
    parent: isize,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

pub struct NativeMirror {
    pub session: Arc<Session>,
    pub pid: u32,
    pub serial: String,
    pub path: String,
    pub args: Vec<String>,
    pub hwnd: isize,
    parent: isize,
    rect: Arc<std::sync::Mutex<RectState>>,
    /// 画面缩放百分比（25–100），只缩放窗口内部的视频画面，不改变投屏窗口/区域大小
    zoom: Arc<AtomicU32>,
    thread: Option<JoinHandle<()>>,
}

impl NativeMirror {
    fn stop(&mut self) {
        self.session.stop();
        #[cfg(windows)]
        {
            if self.hwnd != 0 {
                unsafe {
                    PostMessageW(self.hwnd as HWND, WM_CLOSE, 0, 0);
                }
            }
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        self.hwnd = 0;
    }
}

impl Drop for NativeMirror {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 找到随包/已下载 scrcpy 目录里的 `scrcpy-server` 和 FFmpeg DLL。
pub fn resolve_assets(
    adb: &adbm_core::runner::Adb,
    settings: &serde_json::Map<String, Value>,
) -> Result<(PathBuf, PathBuf), String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(b) = adbm_core::bundled_dir() {
        dirs.push(b.join("scrcpy"));
    }
    let r = adbm_core::scrcpy::resolve(adb, settings);
    if !r.dir.is_empty() {
        dirs.push(PathBuf::from(r.dir));
    }
    for d in dirs {
        let server = d.join("scrcpy-server");
        if server.is_file() {
            if d.join("avcodec-63.dll").is_file() && d.join("avutil-61.dll").is_file() {
                return Ok((server, d));
            }
            if let Some(b) = adbm_core::bundled_dir() {
                let bd = b.join("scrcpy");
                if bd.join("avcodec-63.dll").is_file() {
                    return Ok((server, bd));
                }
            }
            return Err("scrcpy-server 存在，但缺少 FFmpeg DLL（avcodec-63.dll / avutil-61.dll）".into());
        }
    }
    Err("缺少 scrcpy-server，无法启动原生投屏（请确认 resources\\scrcpy 完整）".into())
}

#[cfg(windows)]fn emit_stats(handle: &AppHandle, st: adbm_core::scrcpy::Stats) {
    let _ = handle.emit(
        "adbm:event",
        serde_json::json!({"channel": "scrcpy:stats", "payload": st}),
    );
}

pub fn launch(
    app: &Arc<App>,
    serial: &str,
    cfg: &adbm_core::scrcpy::Opts,
    settings: &serde_json::Map<String, Value>,
) -> Result<adbm_core::scrcpy::LaunchResult, String> {
    let adb_path = app
        .adb
        .path()
        .ok_or_else(|| "还没找到可用的 adb，无法启动原生投屏".to_string())?;
    let (server, ffmpeg_dir) = resolve_assets(&app.adb, settings)?;
    stop(app);
    let opts = StartOptions {
        max_size: cfg.max_size.clamp(0, 4096) as u32,
        max_fps: cfg.max_fps.clamp(0, 240) as u32,
        bit_rate: cfg.bit_rate.max(0) as u32,
        turn_screen_off: cfg.turn_screen_off,
    };
    let session = Session::start(&adb_path, serial, &server, &ffmpeg_dir, &opts)?;
    let pid = session.pid();
    let args = adbm_scrcpy::session::encode_server_args(0, &opts);
    let res = adbm_core::scrcpy::LaunchResult {
        pid,
        args,
        path: server.display().to_string(),
        version: format!("{} (native)", adbm_scrcpy::SCRCPY_VERSION),
        dir_adb: false,
    };
    let handle = app.handle.clone();
    {
        let mut g = app.native.lock().unwrap();
        *g = Some(NativeMirror {
            session: session.clone(),
            pid,
            serial: serial.to_string(),
            path: res.path.clone(),
            args: res.args.clone(),
            hwnd: 0,
            parent: 0,
            rect: Arc::new(std::sync::Mutex::new(RectState {
                parent: 0,
                x: 0,
                y: 0,
                w: 0,
                h: 0,
            })),
            zoom: Arc::new(AtomicU32::new(100)),
            thread: None,
        });
    }
    emit_stats(&handle, adbm_core::scrcpy::Stats { pid, ..Default::default() });

    // 每 500ms 推送一次帧率/分辨率；会话异常结束时发 pid=0 收尾
    let monitor_handle = app.handle.clone();
    std::thread::spawn(move || {
        let mut last = (f64::NAN, u32::MAX, u32::MAX);
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let current = {
                let a = monitor_handle.state::<Arc<App>>();
                let g = a.inner().native.lock().unwrap();
                g.as_ref().map(|n| (n.pid, n.session.clone()))
            };
            let Some((cur_pid, cur_session)) = current else { break };
            if cur_pid != pid || !Arc::ptr_eq(&cur_session, &session) {
                break;
            }
            let st = session.stats();
            if !st.alive {
                emit_stats(
                    &monitor_handle,
                    adbm_core::scrcpy::Stats { pid: 0, ..Default::default() },
                );
                break;
            }
            let fps = (st.fps * 10.0).round() / 10.0;
            if (fps, st.width, st.height) != last {
                last = (fps, st.width, st.height);
                emit_stats(
                    &monitor_handle,
                    adbm_core::scrcpy::Stats {
                        pid,
                        fps,
                        w: st.width,
                        h: st.height,
                    },
                );
            }
        }
    });
    Ok(res)
}

pub fn running(app: &Arc<App>) -> Option<(u32, String, String, Vec<String>)> {
    let g = app.native.lock().unwrap();
    let n = g.as_ref()?;
    if !n.session.stats().alive {
        return None;
    }
    Some((n.pid, n.serial.clone(), n.path.clone(), n.args.clone()))
}

pub fn stop(app: &Arc<App>) -> bool {
    let mut g = app.native.lock().unwrap();
    if let Some(mut n) = g.take() {
        n.stop();
        emit_stats(
            &app.handle,
            adbm_core::scrcpy::Stats { pid: 0, ..Default::default() },
        );
        true
    } else {
        false
    }
}

#[cfg(windows)]
fn scale_for_dpi(parent: isize, v: f64) -> f64 {
    if parent == 0 {
        return v;
    }
    let dpi = unsafe { GetDpiForWindow(parent as HWND) };
    if dpi > 0 {
        v * dpi as f64 / 96.0
    } else {
        v
    }
}

#[cfg(windows)]
fn client_to_screen(parent: HWND, x: i32, y: i32) -> (i32, i32) {
    let mut pt = windows_sys::Win32::Foundation::POINT { x, y };
    unsafe {
        ClientToScreen(parent, &mut pt);
    }
    (pt.x, pt.y)
}

#[cfg(windows)]
fn place_owned(hwnd: HWND, parent: isize, x: i32, y: i32, w: i32, h: i32, flags: u32, lift: bool) {
    let (sx, sy) = if parent != 0 {
        client_to_screen(parent as HWND, x, y)
    } else {
        (x, y)
    };
    unsafe {
        if lift {
            SetWindowPos(hwnd, HWND_TOP, sx, sy, w.max(1), h.max(1), flags);
        } else {
            SetWindowPos(
                hwnd,
                0 as HWND,
                sx,
                sy,
                w.max(1),
                h.max(1),
                flags | SWP_NOZORDER,
            );
        }
    }
}

#[cfg(windows)]
pub fn attach(app: &Arc<App>, parent: isize, x: i32, y: i32, w: i32, h: i32) -> bool {
    if parent == 0 {
        return false;
    }
    let (session, rect, zoom) = {
        let mut g = app.native.lock().unwrap();
        let Some(n) = g.as_mut() else { return false };
        if n.hwnd != 0 {
            n.parent = parent;
            let hw = n.hwnd as HWND;
            let scale = scale_for_dpi(parent, 1.0);
            let sx = (x as f64 * scale).round() as i32;
            let sy = (y as f64 * scale).round() as i32;
            let sw = (w as f64 * scale).round() as i32;
            let sh = (h as f64 * scale).round() as i32;
            *n.rect.lock().unwrap() = RectState {
                parent,
                x: sx,
                y: sy,
                w: sw,
                h: sh,
            };
            unsafe {
                SetWindowLongPtrW(hw, GWLP_HWNDPARENT, parent);
            }
            place_owned(hw, parent, sx, sy, sw, sh, 0x0040, true);
            return true;
        }
        (n.session.clone(), n.rect.clone(), n.zoom.clone())
    };
    let sx = scale_for_dpi(parent, x as f64).round() as i32;
    let sy = scale_for_dpi(parent, y as f64).round() as i32;
    let sw = scale_for_dpi(parent, w as f64).round() as i32;
    let sh = scale_for_dpi(parent, h as f64).round() as i32;
    *rect.lock().unwrap() = RectState {
        parent,
        x: sx,
        y: sy,
        w: sw,
        h: sh,
    };
    let (screen_x, screen_y) = client_to_screen(parent as HWND, sx, sy);
    let (tx, rx) = std::sync::mpsc::channel::<Result<isize, String>>();
    let sess = session.clone();
    let rect_for_thread = rect.clone();
    let zoom_for_thread = zoom.clone();
    let frame_posted = Arc::new(AtomicBool::new(false));
    let posted_for_thread = frame_posted.clone();
    let handle = std::thread::Builder::new()
        .name("adbm-native-mirror".into())
        .spawn(move || {
            window_thread(
                parent,
                screen_x,
                screen_y,
                sw,
                sh,
                sess,
                rect_for_thread,
                zoom_for_thread,
                posted_for_thread,
                tx,
            )
        })
        .ok();
    let Some(handle) = handle else { return false };
    let hwnd = match rx.recv_timeout(Duration::from_secs(6)) {
        Ok(Ok(h)) => h,
        _ => {
            let _ = handle.join();
            return false;
        }
    };
    let mut g = app.native.lock().unwrap();
    if let Some(n) = g.as_mut() {
        if n.pid == session.pid() {
            n.hwnd = hwnd;
            n.parent = parent;
            n.thread = Some(handle);
            let h = hwnd as isize;
            place_owned(
                hwnd as HWND,
                parent,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | 0x0040,
                true,
            );
            let posted = frame_posted.clone();
            session.set_frame_notify(Arc::new(move || {
                // 同一时间只挂一条重绘消息，避免帧率高于绘制速度时消息队列堆积、拖影或卡顿。
                if !posted.swap(true, Ordering::AcqRel) {
                    unsafe {
                        PostMessageW(h as HWND, WM_APP_FRAME, 0, 0);
                    }
                }
            }));
            return true;
        }
    }
    let _ = handle.join();
    false
}

#[cfg(not(windows))]
pub fn attach(_app: &Arc<App>, _parent: isize, _x: i32, _y: i32, _w: i32, _h: i32) -> bool {
    false
}

pub fn move_rect(app: &Arc<App>, x: i32, y: i32, w: i32, h: i32) -> bool {
    #[cfg(windows)]
    {
        let g = app.native.lock().unwrap();
        let Some(n) = g.as_ref() else { return false };
        if n.hwnd == 0 {
            return false;
        }
        let sx = scale_for_dpi(n.parent, x as f64).round() as i32;
        let sy = scale_for_dpi(n.parent, y as f64).round() as i32;
        let sw = scale_for_dpi(n.parent, w as f64).round() as i32;
        let sh = scale_for_dpi(n.parent, h as f64).round() as i32;
        *n.rect.lock().unwrap() = RectState {
            parent: n.parent,
            x: sx,
            y: sy,
            w: sw,
            h: sh,
        };
        place_owned(
            n.hwnd as HWND,
            n.parent,
            sx,
            sy,
            sw,
            sh,
            SWP_NOACTIVATE,
            false,
        );
        true
    }
    #[cfg(not(windows))]
    {
        let _ = (app, x, y, w, h);
        false
    }
}

/// 设置原生投屏画面内容缩放（百分比 25–100），只影响窗口内视频绘制区域，
/// 不改变投屏窗口/网页区域本身的大小。
pub fn set_zoom(app: &Arc<App>, percent: f64) -> bool {
    #[cfg(windows)]
    {
        let z = if percent.is_finite() {
            percent.clamp(25.0, 100.0).round() as u32
        } else {
            100
        };
        let g = app.native.lock().unwrap();
        let Some(n) = g.as_ref() else { return false };
        n.zoom.store(z, Ordering::Relaxed);
        if n.hwnd != 0 {
            unsafe {
                PostMessageW(n.hwnd as HWND, WM_APP_REPAINT, 0, 0);
            }
        }
        true
    }
    #[cfg(not(windows))]
    {
        let _ = (app, percent);
        false
    }
}

pub fn show(app: &Arc<App>) -> bool {
    #[cfg(windows)]
    {
        let g = app.native.lock().unwrap();
        let Some(n) = g.as_ref() else { return false };
        if n.hwnd == 0 {
            return false;
        }
        unsafe {
            let hwnd = n.hwnd as HWND;
            ShowWindow(hwnd, SW_SHOWNA);
            SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            InvalidateRect(hwnd, std::ptr::null(), 0);
            PostMessageW(hwnd, WM_APP_FRAME, 0, 0);
        }
        true
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        false
    }
}

pub fn hide(app: &Arc<App>) -> bool {
    #[cfg(windows)]
    {
        let g = app.native.lock().unwrap();
        let Some(n) = g.as_ref() else { return false };
        if n.hwnd == 0 {
            return false;
        }
        unsafe {
            ShowWindow(n.hwnd as HWND, 0);
        }
        true
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        false
    }
}

#[cfg(windows)]
struct WindowCtx {
    session: Arc<Session>,
    hwnd: HWND,
    rect: Arc<std::sync::Mutex<RectState>>,
    zoom: Arc<AtomicU32>,
    last_screen: (i32, i32, i32, i32),
    video_w: u16,
    video_h: u16,
    img_w: usize,
    img_h: usize,
    last_seq: u64,
    /// 窗口线程自己的 BGRA 副本（从 Shared 槽位 memcpy 一次，避免长期持有 Arc 破坏解码侧双缓冲复用）
    frame_data: Vec<u8>,
    frame_pts_us: u64,
    /// 显示节奏：解码线程不等待，这里按 PTS 决定何时把最新帧贴到窗口
    pending_seq: u64,
    pending_due: Instant,
    present_base_pts: Option<u64>,
    present_base_at: Instant,
    present_last_pts: u64,
    frame_posted: Arc<AtomicBool>,
    mem_dc: HDC,
    mem_bmp: HBITMAP,
    mem_old: HGDIOBJ,
    mem_w: i32,
    mem_h: i32,
    mouse_down: bool,
    last_x: i32,
    last_y: i32,
    shift: bool,
    ctrl: bool,
    alt: bool,
    brush: HBRUSH,
}

#[cfg(windows)]
impl WindowCtx {
    fn sync_position(&mut self) {
        let r = *self.rect.lock().unwrap();
        if r.parent == 0 || r.w <= 0 || r.h <= 0 {
            return;
        }
        let (sx, sy) = client_to_screen(r.parent as HWND, r.x, r.y);
        let next = (sx, sy, r.w, r.h);
        if next != self.last_screen {
            self.last_screen = next;
            unsafe {
                SetWindowPos(
                    self.hwnd,
                    0 as HWND,
                    sx,
                    sy,
                    r.w,
                    r.h,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
    }

    fn ensure_frame(&mut self) -> bool {
        let seq = self.session.frame_seq();
        if seq == self.last_seq {
            return false;
        }
        let Some(info) = self.session.copy_latest_bgra(&mut self.frame_data) else {
            return false;
        };
        self.last_seq = info.seq;
        self.frame_pts_us = info.pts_us;
        self.video_w = info.width.min(u16::MAX as usize) as u16;
        self.video_h = info.height.min(u16::MAX as usize) as u16;
        self.img_w = info.width;
        self.img_h = info.height;
        true
    }

    fn reset_present_clock(&mut self, pts: u64, now: Instant) {
        self.present_base_pts = Some(pts);
        self.present_base_at = now;
        self.present_last_pts = pts;
    }

    /// 把 PTS 映射为本机呈现时刻；跨度过大/回退时重建基准并立即显示。
    fn schedule_present(&mut self, pts: u64, now: Instant) -> Instant {
        let Some(bp) = self.present_base_pts else {
            self.reset_present_clock(pts, now);
            return now;
        };
        if pts < self.present_last_pts {
            self.reset_present_clock(pts, now);
            return now;
        }
        self.present_last_pts = pts;
        let due = self.present_base_at + Duration::from_micros(pts.saturating_sub(bp));
        if due > now {
            if due - now <= Duration::from_millis(120) {
                due
            } else {
                self.reset_present_clock(pts, now);
                now
            }
        } else if now.duration_since(due) > Duration::from_millis(200) {
            self.reset_present_clock(pts, now);
            now
        } else {
            due
        }
    }

    /// 由 WM_TIMER 高精度节拍驱动：到点只贴最新帧，中间帧自动丢弃（不积压消息）。
    fn tick_present(&mut self) {
        let Some((seq, pts)) = self.session.frame_meta() else {
            return;
        };
        if seq == self.last_seq {
            return;
        }
        let now = Instant::now();
        if seq != self.pending_seq {
            self.pending_seq = seq;
            self.pending_due = self.schedule_present(pts, now);
        }
        if now < self.pending_due {
            return;
        }
        let hdc = unsafe { GetDC(self.hwnd) };
        if !hdc.is_null() {
            self.draw(hdc);
            unsafe {
                ReleaseDC(self.hwnd, hdc);
            }
        }
    }

    fn dest_rect(&self, cw: i32, ch: i32) -> Option<(i32, i32, i32, i32)> {
        let (fw, fh) = (self.img_w as f64, self.img_h as f64);
        if fw <= 0.0 || fh <= 0.0 || cw <= 0 || ch <= 0 {
            return None;
        }
        // 100% = 按窗口大小等比适应；更低百分比只缩小窗口内部画面，窗口/区域保持铺满舞台。
        let fit = (cw as f64 / fw).min(ch as f64 / fh);
        let z = self.zoom.load(Ordering::Relaxed).clamp(25, 100) as f64 / 100.0;
        let scale = fit * z;
        let dw = (fw * scale).round().max(1.0) as i32;
        let dh = (fh * scale).round().max(1.0) as i32;
        let dx = (cw - dw) / 2;
        let dy = (ch - dh) / 2;
        Some((dx, dy, dw, dh))
    }

    fn ensure_backbuffer(&mut self, hdc: HDC, cw: i32, ch: i32) -> bool {
        if self.mem_dc.is_null() {
            self.mem_dc = unsafe { CreateCompatibleDC(hdc) };
            if self.mem_dc.is_null() {
                return false;
            }
        }
        if self.mem_w == cw && self.mem_h == ch && !self.mem_bmp.is_null() {
            return true;
        }
        unsafe {
            if !self.mem_bmp.is_null() {
                if !self.mem_old.is_null() {
                    SelectObject(self.mem_dc, self.mem_old);
                    self.mem_old = std::ptr::null_mut();
                }
                DeleteObject(self.mem_bmp);
                self.mem_bmp = std::ptr::null_mut();
            }
            let bmp = CreateCompatibleBitmap(hdc, cw, ch);
            if bmp.is_null() {
                return false;
            }
            self.mem_bmp = bmp;
            self.mem_old = SelectObject(self.mem_dc, bmp);
            self.mem_w = cw;
            self.mem_h = ch;
        }
        true
    }

    fn draw(&mut self, hdc: HDC) {
        let mut rc: RECT = unsafe { std::mem::zeroed() };
        unsafe {
            GetClientRect(self.hwnd, &mut rc);
        }
        let cw = rc.right - rc.left;
        let ch = rc.bottom - rc.top;
        if cw <= 0 || ch <= 0 || hdc.is_null() {
            return;
        }
        if !self.ensure_backbuffer(hdc, cw, ch) {
            return;
        }
        let mem = self.mem_dc;
        // 先完整画到内存位图，再一次性 BitBlt 到窗口，避免直接往窗口 DC 分块绘制造成闪烁/撕裂。
        unsafe {
            FillRect(mem, &rc, self.brush);
        }
        self.ensure_frame();
        if self.img_w > 0
            && self.img_h > 0
            && self.frame_data.len() >= self.img_w * self.img_h * 4
        {
            if let Some((dx, dy, dw, dh)) = self.dest_rect(cw, ch) {
                let bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: self.img_w as i32,
                        biHeight: -(self.img_h as i32),
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: 0, // BI_RGB
                        biSizeImage: 0,
                        biXPelsPerMeter: 0,
                        biYPelsPerMeter: 0,
                        biClrUsed: 0,
                        biClrImportant: 0,
                    },
                    bmiColors: [windows_sys::Win32::Graphics::Gdi::RGBQUAD {
                        rgbBlue: 0,
                        rgbGreen: 0,
                        rgbRed: 0,
                        rgbReserved: 0,
                    }],
                };
                unsafe {
                    StretchDIBits(
                        mem,
                        dx,
                        dy,
                        dw,
                        dh,
                        0,
                        0,
                        self.img_w as i32,
                        self.img_h as i32,
                        self.frame_data.as_ptr() as *const _,
                        &bmi,
                        DIB_RGB_COLORS as u32,
                        0x00CC_0020, // SRCCOPY
                    );
                }
            }
        }
        unsafe {
            BitBlt(hdc, 0, 0, cw, ch, mem, 0, 0, SRCCOPY);
        }
    }

    fn client_to_device(&self, cx: i32, cy: i32) -> Option<(i32, i32)> {
        if self.video_w == 0 || self.video_h == 0 {
            return None;
        }
        let mut rc: RECT = unsafe { std::mem::zeroed() };
        unsafe {
            GetClientRect(self.hwnd, &mut rc);
        }
        let (dx, dy, dw, dh) = self.dest_rect(rc.right - rc.left, rc.bottom - rc.top)?;
        if cx < dx || cy < dy || cx >= dx + dw || cy >= dy + dh {
            return None;
        }
        let x = ((cx - dx) as i64 * self.video_w as i64 / dw as i64) as i32;
        let y = ((cy - dy) as i64 * self.video_h as i64 / dh as i64) as i32;
        Some((
            x.clamp(0, self.video_w as i32 - 1),
            y.clamp(0, self.video_h as i32 - 1),
        ))
    }

    fn meta(&self) -> u32 {
        let mut m = 0;
        if self.shift {
            m |= input::META_SHIFT_ON;
        }
        if self.alt {
            m |= input::META_ALT_ON;
        }
        if self.ctrl {
            m |= input::META_CTRL_ON;
        }
        m
    }
}

#[cfg(windows)]
unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_NCCREATE {
        let cs = &*(lparam as *const CREATESTRUCTW);
        let ctx = cs.lpCreateParams as *mut WindowCtx;
        if !ctx.is_null() {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, ctx as isize);
            (*ctx).hwnd = hwnd;
        }
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowCtx;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wparam, lparam);
    }
    let ctx = &mut *ptr;
    match msg {
        WM_ERASEBKGND => 1,
        WM_PAINT => {
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            ctx.draw(hdc);
            EndPaint(hwnd, &ps);
            0
        }
        WM_APP_FRAME => {
            ctx.frame_posted.store(false, Ordering::Release);
            ctx.tick_present();
            0
        }
        WM_APP_REPAINT => {
            InvalidateRect(hwnd, std::ptr::null(), 0);
            0
        }
        WM_TIMER => {
            if wparam == 1 {
                ctx.sync_position();
            } else if wparam == 2 {
                ctx.tick_present();
            }
            0
        }
        WM_SIZE => {
            InvalidateRect(hwnd, std::ptr::null(), 0);
            0
        }
        WM_LBUTTONDOWN => {
            SetFocus(hwnd);
            let x = (lparam & 0xffff) as i16 as i32;
            let y = ((lparam >> 16) & 0xffff) as i16 as i32;
            if let Some((dx, dy)) = ctx.client_to_device(x, y) {
                SetCapture(hwnd);
                ctx.mouse_down = true;
                ctx.last_x = dx;
                ctx.last_y = dy;
                let _ = ctx.session.send_touch(
                    adbm_scrcpy::protocol::ACTION_DOWN,
                    dx,
                    dy,
                    ctx.video_w,
                    ctx.video_h,
                    1.0,
                );
            }
            0
        }
        WM_MOUSEMOVE => {
            if ctx.mouse_down {
                let x = (lparam & 0xffff) as i16 as i32;
                let y = ((lparam >> 16) & 0xffff) as i16 as i32;
                if let Some((dx, dy)) = ctx.client_to_device(x, y) {
                    ctx.last_x = dx;
                    ctx.last_y = dy;
                    let _ = ctx.session.send_touch(
                        adbm_scrcpy::protocol::ACTION_MOVE,
                        dx,
                        dy,
                        ctx.video_w,
                        ctx.video_h,
                        1.0,
                    );
                }
            }
            0
        }
        WM_LBUTTONUP => {
            if ctx.mouse_down {
                ctx.mouse_down = false;
                ReleaseCapture();
                let x = (lparam & 0xffff) as i16 as i32;
                let y = ((lparam >> 16) & 0xffff) as i16 as i32;
                // 手指拖出画面外再抬起时，用最后一次有效坐标发 UP，避免设备端指针卡住。
                let (dx, dy) = ctx
                    .client_to_device(x, y)
                    .unwrap_or((ctx.last_x, ctx.last_y));
                let _ = ctx.session.send_touch(
                    adbm_scrcpy::protocol::ACTION_UP,
                    dx,
                    dy,
                    ctx.video_w,
                    ctx.video_h,
                    0.0,
                );
            }
            0
        }
        WM_MOUSEWHEEL => {
            let delta = ((wparam >> 16) & 0xffff) as i16 as i32;
            let mut pt = windows_sys::Win32::Foundation::POINT {
                x: (lparam & 0xffff) as i16 as i32,
                y: ((lparam >> 16) & 0xffff) as i16 as i32,
            };
            ScreenToClient(hwnd, &mut pt);
            if let Some((dx, dy)) = ctx.client_to_device(pt.x, pt.y) {
                let v = if delta > 0 { 1.0 } else { -1.0 };
                let _ = ctx.session.send_scroll(dx, dy, ctx.video_w, ctx.video_h, 0.0, v);
            }
            0
        }
        WM_KEYDOWN | WM_SYSKEYDOWN => {
            let vk = wparam as u32;
            match vk {
                input::VK_SHIFT => ctx.shift = true,
                input::VK_CONTROL => ctx.ctrl = true,
                input::VK_MENU => ctx.alt = true,
                _ => {
                    if let Some(kc) = input::map_vk(vk) {
                        let _ = ctx.session.send_keycode(
                            adbm_scrcpy::protocol::KEY_ACTION_DOWN,
                            kc,
                            ctx.meta(),
                        );
                    }
                }
            }
            if msg == WM_SYSKEYDOWN {
                // Alt 组合键继续交给默认处理会触发系统菜单，直接吞掉
                return 0;
            }
            0
        }
        WM_KEYUP | WM_SYSKEYUP => {
            let vk = wparam as u32;
            match vk {
                input::VK_SHIFT => ctx.shift = false,
                input::VK_CONTROL => ctx.ctrl = false,
                input::VK_MENU => ctx.alt = false,
                _ => {
                    if let Some(kc) = input::map_vk(vk) {
                        let _ = ctx.session.send_keycode(
                            adbm_scrcpy::protocol::KEY_ACTION_UP,
                            kc,
                            ctx.meta(),
                        );
                    }
                }
            }
            0
        }
        WM_CHAR => {
            if let Some(ch) = char::from_u32(wparam as u32) {
                if !ch.is_control() {
                    let _ = ctx.session.send_text(&ch.to_string());
                }
            }
            0
        }
        WM_KILLFOCUS => {
            ctx.mouse_down = false;
            ctx.shift = false;
            ctx.ctrl = false;
            ctx.alt = false;
            0
        }
        WM_CLOSE => {
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            KillTimer(hwnd, 1);
            KillTimer(hwnd, 2);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[cfg(windows)]
impl Drop for WindowCtx {
    fn drop(&mut self) {
        unsafe {
            if !self.mem_dc.is_null() {
                if !self.mem_bmp.is_null() {
                    if !self.mem_old.is_null() {
                        SelectObject(self.mem_dc, self.mem_old);
                    }
                    DeleteObject(self.mem_bmp);
                }
                DeleteDC(self.mem_dc);
            }
            if !self.brush.is_null() {
                DeleteObject(self.brush as _);
            }
        }
    }
}

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn window_thread(
    parent: isize,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    session: Arc<Session>,
    rect: Arc<std::sync::Mutex<RectState>>,
    zoom: Arc<AtomicU32>,
    frame_posted: Arc<AtomicBool>,
    tx: std::sync::mpsc::Sender<Result<isize, String>>,
) {
    static REGISTERED: AtomicBool = AtomicBool::new(false);
    unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        let class_name = wide("AdbmNativeMirror");
        if !REGISTERED.swap(true, Ordering::SeqCst) {
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: std::ptr::null_mut(),
                hCursor: LoadCursorW(std::ptr::null_mut(), IDC_HAND),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            RegisterClassW(&wc);
        }
        let ws_popup = 0x8000_0000u32;
        let ws_clipsiblings = 0x0400_0000u32;
        let ws_clipchildren = 0x0200_0000u32;
        let ws_ex_toolwindow = 0x0000_0080u32;
        // 关键：WebView2 用 DirectComposition 合成网页层，普通 WS_CHILD 兄弟窗口会被它盖住。
        // 这里创建带 owner 的无边框顶层弹窗（WS_POPUP + WS_EX_TOOLWINDOW），
        // 视觉上浮在投屏舞台上方，跟随主窗口显隐/最小化，不占任务栏。
        let style = ws_popup | ws_clipsiblings | ws_clipchildren;
        let title = wide("ADBM Native Mirror");
        // 与网页 .mirror-stage 背景一致（#0a0e14），缩放画面时两侧/上下留白不出现突兀的黑边
        // COLORREF 为 0x00BBGGRR：R=0x0A、G=0x0E、B=0x14
        let brush = CreateSolidBrush(0x0014_0E0A);
        let ctx = Box::into_raw(Box::new(WindowCtx {
            session,
            hwnd: std::ptr::null_mut(),
            rect,
            zoom,
            last_screen: (x, y, w, h),
            video_w: 0,
            video_h: 0,
            img_w: 0,
            img_h: 0,
            last_seq: 0,
            frame_data: Vec::new(),
            frame_pts_us: 0,
            pending_seq: 0,
            pending_due: Instant::now(),
            present_base_pts: None,
            present_base_at: Instant::now(),
            present_last_pts: 0,
            frame_posted,
            mem_dc: std::ptr::null_mut(),
            mem_bmp: std::ptr::null_mut(),
            mem_old: std::ptr::null_mut(),
            mem_w: 0,
            mem_h: 0,
            mouse_down: false,
            last_x: 0,
            last_y: 0,
            shift: false,
            ctrl: false,
            alt: false,
            brush,
        }));
        let hwnd = CreateWindowExW(
            ws_ex_toolwindow,
            class_name.as_ptr(),
            title.as_ptr(),
            style,
            x,
            y,
            w.max(1),
            h.max(1),
            parent as HWND,
            std::ptr::null_mut(),
            hinst,
            ctx as *const _,
        );
        if hwnd.is_null() {
            let _ = Box::from_raw(ctx);
            let _ = tx.send(Err(format!(
                "创建原生投屏窗口失败：{}",
                std::io::Error::last_os_error()
            )));
            return;
        }
        let _ = tx.send(Ok(hwnd as isize));
        // 提高系统定时器精度，让 4ms 呈现节拍不受默认 15.6ms 粒度限制
        timeBeginPeriod(1);
        // 跟随主窗口拖动/缩放（WebView2 上层弹窗不会随 owner 自动移动）
        SetTimer(hwnd, 1, 30, None);
        // 呈现节拍：只画到点且最新的帧，落后自动跳帧，避免解码线程被 sleep/背压卡住
        SetTimer(hwnd, 2, 4, None);
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        timeEndPeriod(1);
        let _ = Box::from_raw(ctx);
    }
}
