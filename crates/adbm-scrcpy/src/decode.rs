//! 通过随包 FFmpeg DLL 解码 H.264（只依赖稳定的公开 C API 与 AVFrame 前缀布局）。
//!
//! 使用 `libloading` 动态加载 `avcodec-63.dll` / `avutil-61.dll`，避免在
//! windows-gnu 工具链下链接静态 FFmpeg 库。

use libloading::Library;
use std::ffi::{c_char, c_int, c_void, CString};
use std::path::Path;

#[cfg(target_arch = "x86_64")]
use std::arch::x86_64::*;

const AVERROR_EAGAIN: c_int = -11;
const AVERROR_EOF: c_int = -541_478_725;

/// AVFrame 前缀（libavutil frame.h 长期稳定）：只读到 format 字段。
#[repr(C)]
struct AvFramePrefix {
    data: [*mut u8; 8],
    linesize: [c_int; 8],
    extended_data: *mut *mut u8,
    width: c_int,
    height: c_int,
    nb_samples: c_int,
    format: c_int,
}

/// AVPacket 前缀：只读取 data/size，实际内存由 av_packet_alloc 分配。
#[repr(C)]
struct AvPacketPrefix {
    buf: *mut c_void,
    pts: i64,
    dts: i64,
    data: *mut u8,
    size: c_int,
    stream_index: c_int,
    flags: c_int,
}

type FnFindDecoder = unsafe extern "C" fn(*const c_char) -> *const c_void;
type FnAllocContext = unsafe extern "C" fn(*const c_void) -> *mut c_void;
type FnOpen2 = unsafe extern "C" fn(*mut c_void, *const c_void, *mut *mut c_void) -> c_int;
type FnFreeContext = unsafe extern "C" fn(*mut *mut c_void);
type FnFlush = unsafe extern "C" fn(*mut c_void);
type FnSendPacket = unsafe extern "C" fn(*mut c_void, *const c_void) -> c_int;
type FnReceiveFrame = unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int;
type FnPacketAlloc = unsafe extern "C" fn() -> *mut c_void;
type FnPacketFree = unsafe extern "C" fn(*mut *mut c_void);
type FnNewPacket = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type FnPacketUnref = unsafe extern "C" fn(*mut c_void);
type FnFrameAlloc = unsafe extern "C" fn() -> *mut c_void;
type FnFrameFree = unsafe extern "C" fn(*mut *mut c_void);
type FnFrameUnref = unsafe extern "C" fn(*mut c_void);

struct Api {
    _libs: Vec<Library>,
    find_decoder: FnFindDecoder,
    alloc_context: FnAllocContext,
    open2: FnOpen2,
    free_context: FnFreeContext,
    flush: FnFlush,
    send_packet: FnSendPacket,
    receive_frame: FnReceiveFrame,
    packet_alloc: FnPacketAlloc,
    packet_free: FnPacketFree,
    new_packet: FnNewPacket,
    packet_unref: FnPacketUnref,
    frame_alloc: FnFrameAlloc,
    frame_free: FnFrameFree,
    frame_unref: FnFrameUnref,
}

unsafe fn sym<T: Copy>(lib: &Library, name: &[u8]) -> Result<T, String> {
    lib.get::<T>(name)
        .map(|s| *s)
        .map_err(|e| format!("FFmpeg 符号 {} 读取失败：{}", String::from_utf8_lossy(name), e))
}

impl Api {
    fn load(dir: &Path) -> Result<Self, String> {
        let avcodec_path = dir.join("avcodec-63.dll");
        let avutil_path = dir.join("avutil-61.dll");
        let swresample_path = dir.join("swresample-7.dll");
        if !avcodec_path.is_file() || !avutil_path.is_file() {
            return Err(format!("FFmpeg DLL 缺失：{}", dir.display()));
        }
        unsafe {
            // 按依赖顺序从同目录预加载：avutil <- swresample <- avcodec。
            // 直接加载 avcodec 时，Windows 不会自动到 DLL 所在目录找 swresample-7.dll。
            let util_lib = Library::new(&avutil_path)
                .map_err(|e| format!("加载 avutil-61.dll 失败：{:?}", e))?;
            let frame_alloc: FnFrameAlloc = sym(&util_lib, b"av_frame_alloc\0")?;
            let frame_free: FnFrameFree = sym(&util_lib, b"av_frame_free\0")?;
            let frame_unref: FnFrameUnref = sym(&util_lib, b"av_frame_unref\0")?;
            let mut libs = vec![util_lib];
            if swresample_path.is_file() {
                let sw_lib = Library::new(&swresample_path)
                    .map_err(|e| format!("加载 swresample-7.dll 失败：{:?}", e))?;
                libs.push(sw_lib);
            }
            let codec_lib = Library::new(&avcodec_path)
                .map_err(|e| format!("加载 avcodec-63.dll 失败：{:?}", e))?;
            let api = Api {
                find_decoder: sym(&codec_lib, b"avcodec_find_decoder_by_name\0")?,
                alloc_context: sym(&codec_lib, b"avcodec_alloc_context3\0")?,
                open2: sym(&codec_lib, b"avcodec_open2\0")?,
                free_context: sym(&codec_lib, b"avcodec_free_context\0")?,
                flush: sym(&codec_lib, b"avcodec_flush_buffers\0")?,
                send_packet: sym(&codec_lib, b"avcodec_send_packet\0")?,
                receive_frame: sym(&codec_lib, b"avcodec_receive_frame\0")?,
                packet_alloc: sym(&codec_lib, b"av_packet_alloc\0")?,
                packet_free: sym(&codec_lib, b"av_packet_free\0")?,
                new_packet: sym(&codec_lib, b"av_new_packet\0")?,
                packet_unref: sym(&codec_lib, b"av_packet_unref\0")?,
                frame_alloc,
                frame_free,
                frame_unref,
                _libs: {
                    libs.push(codec_lib);
                    libs
                },
            };
            Ok(api)
        }
    }
}

/// 解码后的 YUV420P 帧。
#[derive(Clone)]
pub struct YuvFrame {
    pub width: usize,
    pub height: usize,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
    pub full_range: bool,
}

impl YuvFrame {
    /// 转成自上而下的 BGRA（供 GDI StretchDIBits 直接绘制）。
    /// 复用调用方缓冲区，避免每帧重新分配/缺页造成卡顿。
    pub fn to_bgra(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.to_bgra_into(&mut out);
        out
    }

    /// 把本帧写入 `out`（长度不足时扩容，已有缓冲区直接复用）。
    pub fn to_bgra_into(&self, out: &mut Vec<u8>) {
        let w = self.width;
        let h = self.height;
        let needed = w * h * 4;
        if out.len() != needed {
            out.clear();
            out.resize(needed, 0);
        }
        if w == 0 || h == 0 || self.y.len() < w * h {
            return;
        }
        let cw = (w + 1) / 2;
        let ch = (h + 1) / 2;
        if self.u.len() < cw * ch || self.v.len() < cw * ch {
            return;
        }
        unsafe {
            convert_planes_to_bgra(
                self.y.as_ptr(),
                w as isize,
                self.u.as_ptr(),
                cw as isize,
                self.v.as_ptr(),
                cw as isize,
                w,
                h,
                self.full_range,
                out,
            );
        }
    }
}

/// 将带行跨度的 YUV420P 平面转换为顶部向下的 BGRA。
///
/// # Safety
/// 调用方保证三个平面指针可读、行跨度合法且宽度/高度足够覆盖 `w × h`。
unsafe fn convert_planes_to_bgra(
    y_ptr: *const u8,
    y_stride: isize,
    u_ptr: *const u8,
    u_stride: isize,
    v_ptr: *const u8,
    v_stride: isize,
    w: usize,
    h: usize,
    full_range: bool,
    out: &mut Vec<u8>,
) {
    let needed = w * h * 4;
    if out.len() != needed {
        out.clear();
        out.resize(needed, 0);
    }
    if w == 0 || h == 0 {
        return;
    }
    let mut yt = [0i32; 256];
    let mut ut_g = [0i32; 256];
    let mut ut_b = [0i32; 256];
    let mut vt_r = [0i32; 256];
    let mut vt_g = [0i32; 256];
    for i in 0..256 {
        let yv = i as i32;
        yt[i] = if full_range {
            yv
        } else {
            (((yv - 16) * 255 + 109) / 219).clamp(0, 255)
        };
        let x = yv - 128;
        ut_g[i] = -(88 * x) / 256;
        ut_b[i] = (454 * x) / 256;
        vt_r[i] = (359 * x) / 256;
        vt_g[i] = -(183 * x) / 256;
    }
    #[inline(always)]
    fn clamp8(v: i32) -> u32 {
        if v < 0 {
            0
        } else if v > 255 {
            255
        } else {
            v as u32
        }
    }
    let out_ptr = out.as_mut_ptr();
    #[cfg(target_arch = "x86_64")]
    let (zero, max255, k_y, k_ub, k_ug, k_vr, k_vg, k_128, alpha) = unsafe {
        (
            _mm_setzero_si128(),
            _mm_set1_epi16(255),
            _mm_set1_epi16(10784u16 as i16), // 0.16455 * 65536，配合 y + mulhi(y,k) 得到 1.164*y
            _mm_set1_epi16(227),
            _mm_set1_epi16(-44),
            _mm_set1_epi16(180),
            _mm_set1_epi16(-92),
            _mm_set1_epi16(128),
            _mm_set1_epi16(255),
        )
    };
    for row in 0..h {
        let y_row_ptr = y_ptr.offset(row as isize * y_stride);
        let uv_row = (row / 2) as isize;
        let u_row_ptr = u_ptr.offset(uv_row * u_stride);
        let v_row_ptr = v_ptr.offset(uv_row * v_stride);
        let out_row = row * w * 4;
        let mut col = 0usize;
        #[cfg(target_arch = "x86_64")]
        unsafe {
            // 8 像素一组的 SSE2 转换：在 1080p 帧上比逐像素标量快一个数量级。
            let clamp16 = |v: __m128i| _mm_min_epi16(_mm_max_epi16(v, zero), max255);
            while col + 8 <= w {
                let y8 = _mm_loadl_epi64(y_row_ptr.add(col) as *const __m128i);
                let y16 = _mm_unpacklo_epi8(y8, zero);
                let yp = if full_range {
                    y16
                } else {
                    let yy = _mm_subs_epu16(y16, _mm_set1_epi16(16));
                    let t = _mm_mulhi_epu16(yy, k_y);
                    _mm_min_epi16(_mm_add_epi16(yy, t), max255)
                };
                let uv_idx = col / 2;
                let u4 = _mm_cvtsi32_si128(std::ptr::read_unaligned(
                    u_row_ptr.add(uv_idx) as *const i32,
                ));
                let v4 = _mm_cvtsi32_si128(std::ptr::read_unaligned(
                    v_row_ptr.add(uv_idx) as *const i32,
                ));
                let u16 = _mm_unpacklo_epi8(_mm_unpacklo_epi8(u4, u4), zero);
                let v16 = _mm_unpacklo_epi8(_mm_unpacklo_epi8(v4, v4), zero);
                let uc = _mm_sub_epi16(u16, k_128);
                let vc = _mm_sub_epi16(v16, k_128);
                let ub = _mm_srai_epi16(_mm_mullo_epi16(uc, k_ub), 7);
                let ug = _mm_srai_epi16(_mm_mullo_epi16(uc, k_ug), 7);
                let vr = _mm_srai_epi16(_mm_mullo_epi16(vc, k_vr), 7);
                let vg = _mm_srai_epi16(_mm_mullo_epi16(vc, k_vg), 7);
                let b = clamp16(_mm_add_epi16(yp, ub));
                let g = clamp16(_mm_add_epi16(_mm_add_epi16(yp, ug), vg));
                let r = clamp16(_mm_add_epi16(yp, vr));
                let b8 = _mm_packus_epi16(b, b);
                let g8 = _mm_packus_epi16(g, g);
                let r8 = _mm_packus_epi16(r, r);
                let a8 = _mm_packus_epi16(alpha, alpha);
                // 先各自按字节交错成 BG / RA 的 16 位字，再按字交错得到 B,G,R,A。
                let bg = _mm_unpacklo_epi8(b8, g8);
                let ra = _mm_unpacklo_epi8(r8, a8);
                let o0 = _mm_unpacklo_epi16(bg, ra);
                let o1 = _mm_unpackhi_epi16(bg, ra);
                _mm_storeu_si128(
                    out_ptr.add(out_row + col * 4) as *mut __m128i,
                    o0,
                );
                _mm_storeu_si128(
                    out_ptr.add(out_row + (col + 4) * 4) as *mut __m128i,
                    o1,
                );
                col += 8;
            }
        }
        while col + 1 < w {
            // SAFETY: 调用方已校验跨度/高度，col < w。
            unsafe {
                let ui = *u_row_ptr.add(col / 2) as usize;
                let vi = *v_row_ptr.add(col / 2) as usize;
                let ug = ut_g.get_unchecked(ui) + vt_g.get_unchecked(vi);
                let ub = *ut_b.get_unchecked(ui);
                let vr = *vt_r.get_unchecked(vi);
                for k in 0..2 {
                    let yy = *yt.get_unchecked(*y_row_ptr.add(col + k) as usize);
                    let b = clamp8(yy + ub);
                    let g = clamp8(yy + ug);
                    let r = clamp8(yy + vr);
                    let px = b | (g << 8) | (r << 16) | (255 << 24);
                    (out_ptr.add(out_row + (col + k) * 4) as *mut u32).write_unaligned(px.to_le());
                }
            }
            col += 2;
        }
        if col < w {
            // SAFETY: 同上，单列边界。
            unsafe {
                let ui = *u_row_ptr.add(col / 2) as usize;
                let vi = *v_row_ptr.add(col / 2) as usize;
                let yy = *yt.get_unchecked(*y_row_ptr.add(col) as usize);
                let b = clamp8(yy + *ut_b.get_unchecked(ui));
                let g = clamp8(yy + *ut_g.get_unchecked(ui) + *vt_g.get_unchecked(vi));
                let r = clamp8(yy + *vt_r.get_unchecked(vi));
                let px = b | (g << 8) | (r << 16) | (255 << 24);
                (out_ptr.add(out_row + col * 4) as *mut u32).write_unaligned(px.to_le());
            }
        }
    }
}

pub struct Decoder {
    api: Api,
    ctx: *mut c_void,
    packet: *mut c_void,
    frame: *mut c_void,
}

unsafe impl Send for Decoder {}

impl Decoder {
    pub fn new(dll_dir: &Path) -> Result<Self, String> {
        let api = Api::load(dll_dir)?;
        unsafe {
            let name = CString::new("h264").unwrap();
            let codec = (api.find_decoder)(name.as_ptr());
            if codec.is_null() {
                return Err("FFmpeg 找不到 h264 解码器".into());
            }
            let ctx = (api.alloc_context)(codec);
            if ctx.is_null() {
                return Err("avcodec_alloc_context3 失败".into());
            }
            let ret = (api.open2)(ctx, codec, std::ptr::null_mut());
            if ret < 0 {
                let mut c = ctx;
                (api.free_context)(&mut c);
                return Err(format!("打开 H.264 解码器失败：{}", ret));
            }
            let packet = (api.packet_alloc)();
            let frame = (api.frame_alloc)();
            if packet.is_null() || frame.is_null() {
                let mut ctx2 = ctx;
                (api.free_context)(&mut ctx2);
                return Err("分配 AVPacket/AVFrame 失败".into());
            }
            Ok(Decoder {
                api,
                ctx,
                packet,
                frame,
            })
        }
    }

    pub fn flush(&mut self) {
        unsafe { (self.api.flush)(self.ctx) }
    }

    /// 送入一个压缩包并取出当前能解出的所有帧。
    ///
    /// `config` 包（SPS/PPS）与 scrcpy 自身解码器一样直接跳过：MediaCodec 会把
    /// 参数集随关键帧一起输出，单独喂给 FFmpeg 反而会得到 INVALIDDATA。
    pub fn decode(
        &mut self,
        data: &[u8],
        pts: u64,
        config: bool,
        keyframe: bool,
    ) -> Result<Vec<YuvFrame>, String> {
        if config {
            return Ok(Vec::new());
        }
        unsafe {
            (self.api.packet_unref)(self.packet);
            let ret = (self.api.new_packet)(self.packet, data.len() as c_int);
            if ret < 0 {
                return Err(format!("av_new_packet 失败：{}", ret));
            }
            let pkt = &mut *(self.packet as *mut AvPacketPrefix);
            std::ptr::copy_nonoverlapping(data.as_ptr(), pkt.data, data.len());
            pkt.pts = pts as i64;
            pkt.dts = pkt.pts;
            pkt.flags = if keyframe { 1 } else { 0 };
            let ret = (self.api.send_packet)(self.ctx, self.packet);
            if ret < 0 && ret != AVERROR_EAGAIN {
                return Err(format!("avcodec_send_packet 失败：{}", ret));
            }
            let mut out = Vec::new();
            loop {
                let ret = (self.api.receive_frame)(self.ctx, self.frame);
                if ret == AVERROR_EAGAIN || ret == AVERROR_EOF {
                    break;
                }
                if ret < 0 {
                    return Err(format!("avcodec_receive_frame 失败：{}", ret));
                }
                let frame = &*(self.frame as *const AvFramePrefix);
                let res = extract_frame(frame);
                (self.api.frame_unref)(self.frame);
                match res {
                    Ok(Some(f)) => out.push(f),
                    Ok(None) => {}
                    Err(e) => return Err(e),
                }
                if out.len() > 8 {
                    break;
                }
            }
            Ok(out)
        }
    }

    /// 送入一个压缩包，直接把能解出的帧从 AVFrame 平面转换成 BGRA 并交给
    /// `publish(data, width, height, pts_us)`；返回下一轮可复用的缓冲区。
    ///
    /// 不经过 `YuvFrame` 三平面拷贝，也没有每帧 BGRA 分配，适合投屏热路径。
    pub fn decode_into_bgra<F>(
        &mut self,
        data: &[u8],
        pts: u64,
        keyframe: bool,
        mut bgra: Vec<u8>,
        mut publish: F,
    ) -> Result<Vec<u8>, String>
    where
        F: FnMut(Vec<u8>, usize, usize, u64) -> Vec<u8>,
    {
        unsafe {
            (self.api.packet_unref)(self.packet);
            let ret = (self.api.new_packet)(self.packet, data.len() as c_int);
            if ret < 0 {
                return Err(format!("av_new_packet 失败：{}", ret));
            }
            let pkt = &mut *(self.packet as *mut AvPacketPrefix);
            std::ptr::copy_nonoverlapping(data.as_ptr(), pkt.data, data.len());
            pkt.pts = pts as i64;
            pkt.dts = pkt.pts;
            pkt.flags = if keyframe { 1 } else { 0 };
            let ret = (self.api.send_packet)(self.ctx, self.packet);
            if ret < 0 && ret != AVERROR_EAGAIN {
                return Err(format!("avcodec_send_packet 失败：{}", ret));
            }
            let mut count = 0usize;
            loop {
                let ret = (self.api.receive_frame)(self.ctx, self.frame);
                if ret == AVERROR_EAGAIN || ret == AVERROR_EOF {
                    break;
                }
                if ret < 0 {
                    return Err(format!("avcodec_receive_frame 失败：{}", ret));
                }
                let frame = &*(self.frame as *const AvFramePrefix);
                let w = frame.width.max(0) as usize;
                let h = frame.height.max(0) as usize;
                let full_range = match frame.format {
                    0 => false,  // AV_PIX_FMT_YUV420P
                    12 => true,  // AV_PIX_FMT_YUVJ420P
                    other => {
                        (self.api.frame_unref)(self.frame);
                        return Err(format!("暂不支持的像素格式：{}", other));
                    }
                };
                let y = frame.data[0];
                let u = frame.data[1];
                let v = frame.data[2];
                let ys = frame.linesize[0];
                let us = frame.linesize[1];
                let vs = frame.linesize[2];
                if w == 0 || h == 0 || y.is_null() || u.is_null() || v.is_null() {
                    (self.api.frame_unref)(self.frame);
                    continue;
                }
                let cw = (w + 1) / 2;
                if (ys.unsigned_abs() as usize) < w
                    || (us.unsigned_abs() as usize) < cw
                    || (vs.unsigned_abs() as usize) < cw
                {
                    (self.api.frame_unref)(self.frame);
                    return Err("解码帧行跨度异常".into());
                }
                convert_planes_to_bgra(
                    y,
                    ys as isize,
                    u,
                    us as isize,
                    v,
                    vs as isize,
                    w,
                    h,
                    full_range,
                    &mut bgra,
                );
                (self.api.frame_unref)(self.frame);
                bgra = publish(std::mem::take(&mut bgra), w, h, pts);
                count += 1;
                if count > 8 {
                    break;
                }
            }
            Ok(bgra)
        }
    }
}

unsafe fn extract_frame(frame: &AvFramePrefix) -> Result<Option<YuvFrame>, String> {
    let w = frame.width.max(0) as usize;
    let h = frame.height.max(0) as usize;
    if w == 0 || h == 0 {
        return Ok(None);
    }
    let full_range = match frame.format {
        0 => false,  // AV_PIX_FMT_YUV420P
        12 => true,  // AV_PIX_FMT_YUVJ420P
        other => return Err(format!("暂不支持的像素格式：{}", other)),
    };
    let cw = (w + 1) / 2;
    let ch = (h + 1) / 2;
    let copy_plane = |idx: usize, pw: usize, ph: usize| -> Result<Vec<u8>, String> {
        let base = frame.data[idx];
        let stride = frame.linesize[idx];
        if base.is_null() || stride == 0 || (stride.unsigned_abs() as usize) < pw {
            return Err("解码帧平面为空或行跨度非法".into());
        }
        // with_capacity + extend_from_slice 不预先清零，比 vec![0; n] 少一次整平面 memset。
        let mut out = Vec::with_capacity(pw * ph);
        for row in 0..ph {
            let src = base.offset(row as isize * stride as isize);
            let bytes = std::slice::from_raw_parts(src, pw);
            out.extend_from_slice(bytes);
        }
        Ok(out)
    };
    let y = copy_plane(0, w, h)?;
    let u = copy_plane(1, cw, ch)?;
    let v = copy_plane(2, cw, ch)?;
    Ok(Some(YuvFrame {
        width: w,
        height: h,
        y,
        u,
        v,
        full_range,
    }))
}

impl Drop for Decoder {
    fn drop(&mut self) {
        unsafe {
            let mut ctx = self.ctx;
            (self.api.free_context)(&mut ctx);
            let mut packet = self.packet;
            (self.api.packet_free)(&mut packet);
            let mut frame = self.frame;
            (self.api.frame_free)(&mut frame);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_bundled_ffmpeg_h264_decoder() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/scrcpy");
        let decoder = Decoder::new(&dir).expect("应能加载随包 FFmpeg 并打开 h264 解码器");
        drop(decoder);
    }

    #[test]
    fn converts_black_yuv420p_to_bgra() {
        let frame = YuvFrame {
            width: 4,
            height: 2,
            y: vec![16; 8],
            u: vec![128; 2],
            v: vec![128; 2],
            full_range: false,
        };
        let bgra = frame.to_bgra();
        assert_eq!(bgra.len(), 4 * 2 * 4);
        assert_eq!(&bgra[0..4], &[0, 0, 0, 255]);
    }

    #[test]
    fn converts_colored_yuv420p_in_bgra_order() {
        // 近似肤色：YUV(100,124,143) 应得到 R>G≈B，而不是 R/G 对调后的发绿画面。
        let frame = YuvFrame {
            width: 8,
            height: 2,
            y: vec![100; 16],
            u: vec![124; 4],
            v: vec![143; 4],
            full_range: false,
        };
        let bgra = frame.to_bgra();
        let (b, g, r) = (bgra[0] as i32, bgra[1] as i32, bgra[2] as i32);
        assert_eq!(bgra[3], 255);
        assert!((85..=93).contains(&b), "b={b}");
        assert!((85..=92).contains(&g), "g={g}");
        assert!((115..=122).contains(&r), "r={r}");
        assert!(r > g + 20, "颜色通道顺序错误：b={b} g={g} r={r}");
    }
}
