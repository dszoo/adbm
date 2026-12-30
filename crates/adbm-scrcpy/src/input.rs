//! 键盘/鼠标到 Android keycode 的简单映射（MVP 覆盖常用控制键）。

/// Android KeyEvent keycode（与 `android.view.KeyEvent` 一致）。
pub const KEYCODE_HOME: u32 = 3;
pub const KEYCODE_BACK: u32 = 4;
pub const KEYCODE_DPAD_UP: u32 = 19;
pub const KEYCODE_DPAD_DOWN: u32 = 20;
pub const KEYCODE_DPAD_LEFT: u32 = 21;
pub const KEYCODE_DPAD_RIGHT: u32 = 22;
pub const KEYCODE_VOLUME_UP: u32 = 24;
pub const KEYCODE_VOLUME_DOWN: u32 = 25;
pub const KEYCODE_POWER: u32 = 26;
pub const KEYCODE_TAB: u32 = 61;
pub const KEYCODE_ENTER: u32 = 66;
pub const KEYCODE_DEL: u32 = 67;
pub const KEYCODE_PAGE_UP: u32 = 92;
pub const KEYCODE_PAGE_DOWN: u32 = 93;
pub const KEYCODE_ESCAPE: u32 = 111;
pub const KEYCODE_FORWARD_DEL: u32 = 112;
pub const KEYCODE_MOVE_HOME: u32 = 122;
pub const KEYCODE_MOVE_END: u32 = 123;
pub const KEYCODE_INSERT: u32 = 124;
pub const KEYCODE_F1: u32 = 131;
pub const KEYCODE_F12: u32 = 142;

pub const META_SHIFT_ON: u32 = 0x1;
pub const META_ALT_ON: u32 = 0x02;
pub const META_CTRL_ON: u32 = 0x1000;

/// Windows 虚拟键码（`WM_KEYDOWN` 的 wParam）。
pub const VK_BACK: u32 = 0x08;
pub const VK_TAB: u32 = 0x09;
pub const VK_RETURN: u32 = 0x0D;
pub const VK_ESCAPE: u32 = 0x1B;
pub const VK_SPACE: u32 = 0x20;
pub const VK_LEFT: u32 = 0x25;
pub const VK_UP: u32 = 0x26;
pub const VK_RIGHT: u32 = 0x27;
pub const VK_DOWN: u32 = 0x28;
pub const VK_DELETE: u32 = 0x2E;
pub const VK_HOME: u32 = 0x24;
pub const VK_END: u32 = 0x23;
pub const VK_PRIOR: u32 = 0x21;
pub const VK_NEXT: u32 = 0x22;
pub const VK_INSERT: u32 = 0x2D;
pub const VK_SHIFT: u32 = 0x10;
pub const VK_CONTROL: u32 = 0x11;
pub const VK_MENU: u32 = 0x12;

/// 只映射控制键；可打印字符由 `WM_CHAR` 走 `inject_text`。
pub fn map_vk(vk: u32) -> Option<u32> {
    match vk {
        0x08 => Some(KEYCODE_DEL),
        0x09 => Some(KEYCODE_TAB),
        0x0D => Some(KEYCODE_ENTER),
        0x1B => Some(KEYCODE_BACK),
        0x21 => Some(KEYCODE_PAGE_UP),
        0x22 => Some(KEYCODE_PAGE_DOWN),
        0x23 => Some(KEYCODE_MOVE_END),
        0x24 => Some(KEYCODE_MOVE_HOME),
        0x25 => Some(KEYCODE_DPAD_LEFT),
        0x26 => Some(KEYCODE_DPAD_UP),
        0x27 => Some(KEYCODE_DPAD_RIGHT),
        0x28 => Some(KEYCODE_DPAD_DOWN),
        0x2D => Some(KEYCODE_INSERT),
        0x2E => Some(KEYCODE_FORWARD_DEL),
        0x70..=0x7B => Some(KEYCODE_F1 + (vk - 0x70)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_control_keys() {
        assert_eq!(map_vk(VK_BACK), Some(KEYCODE_DEL));
        assert_eq!(map_vk(VK_RETURN), Some(KEYCODE_ENTER));
        assert_eq!(map_vk(VK_ESCAPE), Some(KEYCODE_BACK));
        assert_eq!(map_vk(0x70), Some(KEYCODE_F1));
        assert_eq!(map_vk(0x7B), Some(KEYCODE_F12));
        assert_eq!(map_vk(0x41), None);
    }
}
