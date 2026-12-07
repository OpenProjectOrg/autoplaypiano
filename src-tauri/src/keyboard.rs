// Keyboard automation using Windows SendInput API with Hardware Scan Codes
#[cfg(windows)]
pub mod win_impl {
    use std::mem::size_of;
    use std::thread::sleep;
    use std::time::Duration;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MAPVK_VK_TO_VSC, VK_ESCAPE, VK_F6, VK_SHIFT,
    };

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn timeBeginPeriod(uPeriod: u32) -> u32;
        fn timeEndPeriod(uPeriod: u32) -> u32;
    }

    /// RAII guard enabling 1ms Windows multimedia timer resolution during playback.
    pub struct HighResTimerGuard;

    impl HighResTimerGuard {
        pub fn new() -> Self {
            unsafe {
                timeBeginPeriod(1);
            }
            Self
        }
    }

    impl Drop for HighResTimerGuard {
        fn drop(&mut self) {
            unsafe {
                timeEndPeriod(1);
            }
        }
    }

    #[derive(Debug, Clone, Copy)]
    pub struct KeyTarget {
        pub vk: u16,
        pub scan: u16,
        pub shift: bool,
    }

    pub fn char_to_key_target(c: char) -> Option<KeyTarget> {
        let (vk, shift) = match c {
            'a'..='z' => (0x41 + (c as u16 - 'a' as u16), false),
            'A'..='Z' => (0x41 + (c as u16 - 'A' as u16), true),
            '0'..='9' => (0x30 + (c as u16 - '0' as u16), false),
            '!' => (0x31, true), // 1
            '@' => (0x32, true), // 2
            '#' => (0x33, true), // 3
            '$' => (0x34, true), // 4
            '%' => (0x35, true), // 5
            '^' => (0x36, true), // 6
            '&' => (0x37, true), // 7
            '*' => (0x38, true), // 8
            '(' => (0x39, true), // 9
            ')' => (0x30, true), // 0
            _ => return None,
        };

        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 };

        Some(KeyTarget { vk, scan, shift })
    }

    fn make_scan_input(scan: u16, key_up: bool) -> INPUT {
        let mut flags = KEYEVENTF_SCANCODE;
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }

        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    pub fn send_inputs(inputs: &[INPUT]) {
        if inputs.is_empty() {
            return;
        }
        unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                size_of::<INPUT>() as i32,
            );
        }
    }

    pub fn press_single_key(target: KeyTarget, hold_ms: u64) {
        let shift_scan = unsafe { MapVirtualKeyW(VK_SHIFT as u32, MAPVK_VK_TO_VSC) as u16 };
        let mut down_inputs = Vec::new();
        let mut up_inputs = Vec::new();

        if target.shift {
            down_inputs.push(make_scan_input(shift_scan, false));
            up_inputs.push(make_scan_input(shift_scan, true));
        }

        down_inputs.push(make_scan_input(target.scan, false));
        up_inputs.insert(0, make_scan_input(target.scan, true));

        send_inputs(&down_inputs);
        sleep(Duration::from_millis(hold_ms.clamp(20, 60)));
        send_inputs(&up_inputs);
    }

    /// Presses only unshifted targets down (for mixed-chord SHIFT_GAP_MS staggering).
    pub fn press_plain_down(targets: &[KeyTarget]) {
        let down_inputs: Vec<INPUT> = targets
            .iter()
            .filter(|t| !t.shift)
            .map(|t| make_scan_input(t.scan, false))
            .collect();
        send_inputs(&down_inputs);
    }

    /// Presses SHIFT + shifted targets down cleanly using hardware scan codes.
    pub fn press_shifted_down(targets: &[KeyTarget]) {
        let shifted: Vec<u16> = targets.iter().filter(|t| t.shift).map(|t| t.scan).collect();
        if shifted.is_empty() {
            return;
        }
        let shift_scan = unsafe { MapVirtualKeyW(VK_SHIFT as u32, MAPVK_VK_TO_VSC) as u16 };
        let mut down_inputs = Vec::with_capacity(shifted.len() + 1);
        down_inputs.push(make_scan_input(shift_scan, false));
        for scan in shifted {
            down_inputs.push(make_scan_input(scan, false));
        }
        send_inputs(&down_inputs);
    }

    /// Presses one or more keys down without blocking. Mixed chords (unshifted + shifted)
    /// press unshifted keys before holding SHIFT so unshifted keys aren't corrupted.
    pub fn press_targets_down(targets: &[KeyTarget]) {
        if targets.is_empty() {
            return;
        }

        let shift_scan = unsafe { MapVirtualKeyW(VK_SHIFT as u32, MAPVK_VK_TO_VSC) as u16 };
        let has_shifted = targets.iter().any(|t| t.shift);
        let mut down_inputs = Vec::new();

        for t in targets.iter().filter(|t| !t.shift) {
            down_inputs.push(make_scan_input(t.scan, false));
        }

        if has_shifted {
            down_inputs.push(make_scan_input(shift_scan, false));
            for t in targets.iter().filter(|t| t.shift) {
                down_inputs.push(make_scan_input(t.scan, false));
            }
        }

        send_inputs(&down_inputs);
    }

    /// Releases previously pressed keys cleanly without blocking.
    pub fn release_targets_up(targets: &[KeyTarget]) {
        if targets.is_empty() {
            return;
        }

        let shift_scan = unsafe { MapVirtualKeyW(VK_SHIFT as u32, MAPVK_VK_TO_VSC) as u16 };
        let has_shifted = targets.iter().any(|t| t.shift);
        let mut up_inputs = Vec::with_capacity(targets.len() + 1);

        for t in targets.iter().filter(|t| !t.shift) {
            up_inputs.push(make_scan_input(t.scan, true));
        }
        for t in targets.iter().filter(|t| t.shift) {
            up_inputs.push(make_scan_input(t.scan, true));
        }
        if has_shifted {
            up_inputs.push(make_scan_input(shift_scan, true));
        }
        send_inputs(&up_inputs);
    }

    pub fn press_chord(targets: &[KeyTarget], hold_ms: u64) {
        if targets.is_empty() {
            return;
        }

        press_targets_down(targets);
        sleep(Duration::from_millis(hold_ms.clamp(30, 70)));
        release_targets_up(targets);
    }

    pub fn is_f6_pressed() -> bool {
        unsafe { (GetAsyncKeyState(VK_F6 as i32) as u16 & 0x8000) != 0 }
    }

    pub fn is_esc_pressed() -> bool {
        unsafe { (GetAsyncKeyState(VK_ESCAPE as i32) as u16 & 0x8000) != 0 }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::win_impl::HighResTimerGuard;
    use std::thread::sleep;
    use std::time::{Duration, Instant};

    #[test]
    fn high_res_deadline_loop_tracks_musescore_286ms_beats() {
        let _guard = HighResTimerGuard::new();
        let start = Instant::now();
        let mut deadline = start;
        for _ in 0..4 {
            deadline += Duration::from_millis(286);
            loop {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let rem = deadline.saturating_duration_since(now);
                if rem > Duration::from_millis(12) {
                    sleep(Duration::from_millis(8));
                } else if rem > Duration::from_millis(2) {
                    sleep(Duration::from_millis(1));
                } else {
                    std::thread::yield_now();
                }
            }
        }
        let elapsed_ms = start.elapsed().as_millis();
        println!("4 x 286ms beats elapsed: {}ms (target: 1144ms)", elapsed_ms);
        assert!(
            elapsed_ms >= 1138 && elapsed_ms <= 1165,
            "Expected ~1144ms, got {}ms",
            elapsed_ms
        );
    }
}
