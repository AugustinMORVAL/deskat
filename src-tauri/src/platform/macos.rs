use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSScreen};
use objc2_core_graphics::{CGDisplayBounds, CGMainDisplayID};
use objc2_foundation::{NSNumber, NSString};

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
        let key = NSString::from_str("NSScreenNumber");
        screens
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let id = s
                    .deviceDescription()
                    .objectForKey(&key)
                    .and_then(|n| n.downcast::<NSNumber>().ok())
                    .map_or(i as u32, |n| n.unsignedIntValue());
                Monitor::new(id.to_string(), i == 0, to_top_left(s.frame()), to_top_left(s.visibleFrame()), s.backingScaleFactor())
            })
            .collect()
    }

    fn cursor_position(&self) -> (f64, f64) {
        let p = NSEvent::mouseLocation();
        (p.x, primary_height() - p.y)
    }

    fn set_click_through(&self, window: &tauri::WebviewWindow, ignore: bool) -> tauri::Result<()> {
        window.set_ignore_cursor_events(ignore)
    }
}
