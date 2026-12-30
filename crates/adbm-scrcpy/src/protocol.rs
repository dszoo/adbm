//! scrcpy 5.1 线协议类型与序列化。
//!
//! 帧头/控制消息布局来自 scrcpy 5.1 的 `demuxer.c`、`control_msg.c` 与
//! `DeviceMessageWriter.java`，集中放在这里方便核对与升级。

pub const CODEC_ID_H264: u32 = 0x6832_3634; // "h264"

pub const PACKET_FLAG_CONFIG: u64 = 1 << 62;
pub const PACKET_FLAG_KEY_FRAME: u64 = 1 << 61;
pub const PACKET_PTS_MASK: u64 = PACKET_FLAG_KEY_FRAME - 1;
pub const PACKET_HEADER_SIZE: usize = 12;
pub const PACKET_MAX_SIZE: usize = 64 * 1024 * 1024;

/// 鼠标/手指 pointer id，按 u64 编码（对应 -1 / -2）。
pub const POINTER_ID_MOUSE: u64 = u64::MAX;
pub const POINTER_ID_GENERIC_FINGER: u64 = u64::MAX - 1;
pub const POINTER_ID_VIRTUAL_FINGER: u64 = u64::MAX - 2;

pub const ACTION_DOWN: u8 = 0;
pub const ACTION_UP: u8 = 1;
pub const ACTION_MOVE: u8 = 2;
pub const ACTION_CANCEL: u8 = 3;

pub const KEY_ACTION_DOWN: u8 = 0;
pub const KEY_ACTION_UP: u8 = 1;

pub const INJECT_TEXT_MAX_LEN: usize = 300;
pub const CLIPBOARD_TEXT_MAX_LEN: usize = (1 << 18) - 14;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoHeader {
    Session {
        width: u32,
        height: u32,
        client_resized: bool,
    },
    Media {
        pts: u64,
        config: bool,
        keyframe: bool,
        len: u32,
    },
}

/// 解析 12 字节视频包头。`header[0] & 0x80` 为 session packet。
pub fn parse_video_header(buf: &[u8]) -> Result<VideoHeader, String> {
    if buf.len() != PACKET_HEADER_SIZE {
        return Err(format!("帧头长度错误：{}", buf.len()));
    }
    if buf[0] & 0x80 != 0 {
        let width = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
        let height = u32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
        if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
            return Err(format!("非法会话尺寸：{}x{}", width, height));
        }
        return Ok(VideoHeader::Session {
            width,
            height,
            client_resized: buf[3] & 1 != 0,
        });
    }
    let pts_flags = u64::from_be_bytes([
        buf[0], buf[1], buf[2], buf[3], buf[4], buf[5], buf[6], buf[7],
    ]);
    let len = u32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
    if len == 0 || len as usize > PACKET_MAX_SIZE {
        return Err(format!("非法视频包长度：{}", len));
    }
    Ok(VideoHeader::Media {
        pts: pts_flags & PACKET_PTS_MASK,
        config: pts_flags & PACKET_FLAG_CONFIG != 0,
        keyframe: pts_flags & PACKET_FLAG_KEY_FRAME != 0,
        len,
    })
}

fn put_be16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_be_bytes());
}
fn put_be32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}
fn put_be64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn put_position(out: &mut Vec<u8>, x: i32, y: i32, screen_w: u16, screen_h: u16) {
    put_be32(out, x as u32);
    put_be32(out, y as u32);
    put_be16(out, screen_w);
    put_be16(out, screen_h);
}

/// 截断到 UTF-8 边界，避免把多字节字符切坏。
pub fn utf8_truncate(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// 0x00 INJECT_KEYCODE
pub fn encode_keycode(action: u8, keycode: u32, repeat: u32, metastate: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(14);
    out.push(0);
    out.push(action);
    put_be32(&mut out, keycode);
    put_be32(&mut out, repeat);
    put_be32(&mut out, metastate);
    out
}

/// 0x01 INJECT_TEXT
pub fn encode_text(text: &str) -> Vec<u8> {
    let t = utf8_truncate(text, INJECT_TEXT_MAX_LEN);
    let mut out = Vec::with_capacity(5 + t.len());
    out.push(1);
    put_be32(&mut out, t.len() as u32);
    out.extend_from_slice(t.as_bytes());
    out
}

/// 0x02 INJECT_TOUCH_EVENT
pub fn encode_touch(
    action: u8,
    pointer_id: u64,
    x: i32,
    y: i32,
    screen_w: u16,
    screen_h: u16,
    pressure: f32,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(32);
    out.push(2);
    out.push(action);
    put_be64(&mut out, pointer_id);
    put_position(&mut out, x, y, screen_w, screen_h);
    let p = (pressure.clamp(0.0, 1.0) * 65535.0).round() as u16;
    put_be16(&mut out, p);
    put_be32(&mut out, 0); // action_button
    put_be32(&mut out, 0); // buttons
    out
}

/// f32 -> i16 fixed point（scrcpy `sc_float_to_i16fp`）
fn float_to_i16fp(v: f32) -> i16 {
    (v.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

/// 0x03 INJECT_SCROLL_EVENT（hscroll/vscroll 单位与 scrcpy 一致，取值 [-16,16]）
pub fn encode_scroll(
    x: i32,
    y: i32,
    screen_w: u16,
    screen_h: u16,
    hscroll: f32,
    vscroll: f32,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(21);
    out.push(3);
    put_position(&mut out, x, y, screen_w, screen_h);
    let hs = float_to_i16fp((hscroll / 16.0).clamp(-1.0, 1.0)) as u16;
    let vs = float_to_i16fp((vscroll / 16.0).clamp(-1.0, 1.0)) as u16;
    put_be16(&mut out, hs);
    put_be16(&mut out, vs);
    put_be32(&mut out, 0); // buttons
    out
}

/// 0x04 BACK_OR_SCREEN_ON（action: 0 down / 1 up）
pub fn encode_back_or_screen_on(action: u8) -> Vec<u8> {
    vec![4, action]
}

/// 0x08 GET_CLIPBOARD（copy_key: 0 none / 1 copy / 2 cut）
pub fn encode_get_clipboard(copy_key: u8) -> Vec<u8> {
    vec![8, copy_key]
}

/// 0x09 SET_CLIPBOARD
pub fn encode_set_clipboard(sequence: u64, paste: bool, text: &str) -> Vec<u8> {
    let t = utf8_truncate(text, CLIPBOARD_TEXT_MAX_LEN);
    let mut out = Vec::with_capacity(14 + t.len());
    out.push(9);
    put_be64(&mut out, sequence);
    out.push(u8::from(paste));
    put_be32(&mut out, t.len() as u32);
    out.extend_from_slice(t.as_bytes());
    out
}

/// 0x0a SET_DISPLAY_POWER
pub fn encode_display_power(on: bool) -> Vec<u8> {
    vec![10, u8::from(on)]
}

/// 0x0b ROTATE_DEVICE
pub fn encode_rotate_device() -> Vec<u8> {
    vec![11]
}

/// 0x15 RESIZE_DISPLAY
pub fn encode_resize_display(width: u16, height: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(5);
    out.push(21);
    put_be16(&mut out, width);
    put_be16(&mut out, height);
    out
}

/// 设备控制消息（scrcpy DeviceMessage）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceMessage {
    Clipboard(String),
    AckClipboard(u64),
    UhidOutput { id: u16, data: Vec<u8> },
}

/// 解析一条设备控制消息；数据不完整时返回 `Ok(None)`。
pub fn parse_device_message(buf: &[u8]) -> Result<Option<(DeviceMessage, usize)>, String> {
    if buf.is_empty() {
        return Ok(None);
    }
    match buf[0] {
        0 => {
            if buf.len() < 5 {
                return Ok(None);
            }
            let n = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;
            if buf.len() < 5 + n {
                return Ok(None);
            }
            let text = String::from_utf8_lossy(&buf[5..5 + n]).into_owned();
            Ok(Some((DeviceMessage::Clipboard(text), 5 + n)))
        }
        1 => {
            if buf.len() < 9 {
                return Ok(None);
            }
            let seq = u64::from_be_bytes([
                buf[1], buf[2], buf[3], buf[4], buf[5], buf[6], buf[7], buf[8],
            ]);
            Ok(Some((DeviceMessage::AckClipboard(seq), 9)))
        }
        2 => {
            if buf.len() < 5 {
                return Ok(None);
            }
            let id = u16::from_be_bytes([buf[1], buf[2]]);
            let n = u16::from_be_bytes([buf[3], buf[4]]) as usize;
            if buf.len() < 5 + n {
                return Ok(None);
            }
            Ok(Some((
                DeviceMessage::UhidOutput {
                    id,
                    data: buf[5..5 + n].to_vec(),
                },
                5 + n,
            )))
        }
        other => Err(format!("未知设备消息类型：{}", other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_session_and_media_headers() {
        let mut h = [0u8; 12];
        h[0] = 0x80;
        h[3] = 1;
        h[4..8].copy_from_slice(&1080u32.to_be_bytes());
        h[8..12].copy_from_slice(&2400u32.to_be_bytes());
        assert_eq!(
            parse_video_header(&h).unwrap(),
            VideoHeader::Session {
                width: 1080,
                height: 2400,
                client_resized: true
            }
        );

        let mut m = [0u8; 12];
        let pts = 123_456u64;
        let flags = PACKET_FLAG_KEY_FRAME | pts;
        m[0..8].copy_from_slice(&flags.to_be_bytes());
        m[8..12].copy_from_slice(&42u32.to_be_bytes());
        assert_eq!(
            parse_video_header(&m).unwrap(),
            VideoHeader::Media {
                pts,
                config: false,
                keyframe: true,
                len: 42
            }
        );

        let mut c = [0u8; 12];
        c[0..8].copy_from_slice(&PACKET_FLAG_CONFIG.to_be_bytes());
        c[8..12].copy_from_slice(&7u32.to_be_bytes());
        assert_eq!(
            parse_video_header(&c).unwrap(),
            VideoHeader::Media {
                pts: 0,
                config: true,
                keyframe: false,
                len: 7
            }
        );
        assert!(parse_video_header(&[0u8; 11]).is_err());
        assert!(parse_video_header(&[0u8; 12]).is_err());
    }

    #[test]
    fn control_message_layout_matches_scrcpy() {
        let k = encode_keycode(KEY_ACTION_DOWN, 4, 0, 0);
        assert_eq!(k, vec![0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]);

        let t = encode_text("hi");
        assert_eq!(t, vec![1, 0, 0, 0, 2, b'h', b'i']);

        let touch = encode_touch(ACTION_DOWN, POINTER_ID_GENERIC_FINGER, 100, 200, 1080, 2400, 1.0);
        assert_eq!(touch.len(), 32);
        assert_eq!(touch[0], 2);
        assert_eq!(touch[1], ACTION_DOWN);
        assert_eq!(&touch[2..10], &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe]);
        assert_eq!(&touch[22..24], &[0xff, 0xff]);

        let scroll = encode_scroll(10, 20, 1080, 2400, 0.0, 16.0);
        assert_eq!(scroll.len(), 21);
        assert_eq!(&scroll[15..17], &[0x7f, 0xff]);

        let cb = encode_set_clipboard(7, true, "ab");
        assert_eq!(cb.len(), 10 + 4 + 2);
        assert_eq!(cb[0], 9);
        assert_eq!(cb[9], 1);
    }

    #[test]
    fn device_message_parsing() {
        let mut b = vec![0];
        b.extend_from_slice(&2u32.to_be_bytes());
        b.extend_from_slice(b"ok");
        let (m, n) = parse_device_message(&b).unwrap().unwrap();
        assert_eq!(m, DeviceMessage::Clipboard("ok".into()));
        assert_eq!(n, b.len());
        assert!(parse_device_message(&b[..3]).unwrap().is_none());
    }
}
