use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSScreen};
use objc2_core_graphics::{CGDisplayBounds, CGMainDisplayID};

use super::*;

pub struct MacOs;

/// Height of the primary screen: Cocoa's global y axis (bottom-left origin) flips around it.
fn primary_height() -> f64 {
    CGDisplayBounds(CGMainDisplayID()).size.height
}

impl PlatformAdapter for MacOs {
    fn monitors(&self) -> Vec<Monitor> {
        let Some(mtm) = MainThreadMarker::new() else {
            return Vec::new();
        };
        let screens = NSScreen::screens(mtm);
        // screens[0] is the primary screen (menu bar, global origin).
        let primary_h = screens.firstObject().map_or(0.0, |s| s.frame().size.height);
        let to_top_left = |r: objc2_foundation::NSRect| Rect {
            x: r.origin.x,
            y: primary_h - (r.origin.y + r.size.height),
            w: r.size.width,
            h: r.size.height,
        };
        screens
            .iter()
            .enumerate()
            .map(|(i, s)| Monitor {
                frame: to_top_left(s.frame()),
                work_area: to_top_left(s.visibleFrame()),
                scale_factor: s.backingScaleFactor(),
                primary: i == 0,
            })
            .collect()
    }

    // M4: CGWindowListCopyWindowInfo (needs Screen Recording for titles).
    fn list_windows(&self) -> Vec<WindowInfo> {
        Vec::new()
    }

    fn cursor_position(&self) -> (f64, f64) {
        let p = NSEvent::mouseLocation();
        (p.x, primary_height() - p.y)
    }

    fn set_click_through(&self, window: &tauri::WebviewWindow, ignore: bool) -> tauri::Result<()> {
        window.set_ignore_cursor_events(ignore)
    }

    // M3: CGEventTap listen-only counter (Input Monitoring).
    fn input_activity(&self) -> InputActivity {
        InputActivity::default()
    }

    // M5: CoreMediaIO / CoreAudio "device is running somewhere".
    fn camera_or_mic_in_use(&self) -> bool {
        false
    }

    // M3/M4: CGPreflightScreenCaptureAccess, AXIsProcessTrusted, IOHIDCheckAccess.
    fn permission_status(&self, _kind: PermissionKind) -> PermissionStatus {
        PermissionStatus::Unknown
    }

    // M3/M4: CGRequestScreenCaptureAccess, AXIsProcessTrustedWithOptions, IOHIDRequestAccess.
    fn request_permission(&self, kind: PermissionKind) -> PermissionStatus {
        self.permission_status(kind)
    }
}
