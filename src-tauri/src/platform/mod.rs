//! All OS-specific code lives behind `PlatformAdapter` (PLAN.md §1).
//! Coordinates are GLOBAL logical points, origin = top-left of the primary screen, y down.
//! The Windows port is a new impl of this trait, not a rewrite.
//! The structs here serialize straight to the IPC contract (src/types/ipc.ts).

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::MacOs as Native;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
    fn bottom(&self) -> f64 {
        self.y + self.h
    }
    fn right(&self) -> f64 {
        self.x + self.w
    }
}

/// `MonitorInfo` in ipc.ts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Monitor {
    pub id: String,
    pub primary: bool,
    pub frame: Rect,
    /// Frame minus Dock and menu bar (later: taskbar).
    pub work_area: Rect,
    pub scale_factor: f64,
    pub ground_y: f64,
    pub dock: Option<Rect>,
}

/// An auto-hidden Dock still leaves a few points of inset; anything thinner is "no Dock".
const MIN_DOCK: f64 = 10.0;

impl Monitor {
    /// Infers the Dock from the frame vs work-area insets. The top inset is the menu bar, never
    /// the Dock. ponytail: the Dock rect spans the whole edge (its real length needs AX or names).
    pub fn new(id: String, primary: bool, frame: Rect, work_area: Rect, scale_factor: f64) -> Self {
        let (f, wa) = (frame, work_area);
        let (bottom, left, right) = (f.bottom() - wa.bottom(), wa.x - f.x, f.right() - wa.right());
        let dock = if bottom > MIN_DOCK {
            Some(Rect { x: f.x, y: wa.bottom(), w: f.w, h: bottom })
        } else if left > MIN_DOCK {
            Some(Rect { x: f.x, y: wa.y, w: left, h: wa.h })
        } else if right > MIN_DOCK {
            Some(Rect { x: wa.right(), y: wa.y, w: right, h: wa.h })
        } else {
            None
        };
        let ground_y = if bottom > MIN_DOCK { wa.bottom() } else { f.bottom() };
        Monitor { id, primary, frame, work_area, scale_factor, ground_y, dock }
    }
}

pub trait PlatformAdapter: Send + Sync {
    /// Must be called on the main thread on macOS (returns empty otherwise).
    fn monitors(&self) -> Vec<Monitor>;
    /// Cheap, callable from any thread, no allocation.
    fn cursor_position(&self) -> (f64, f64);
    fn set_click_through(&self, window: &tauri::WebviewWindow, ignore: bool) -> tauri::Result<()>;
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: Rect = Rect { x: 0.0, y: 0.0, w: 1512.0, h: 982.0 };
    fn mon(work_area: Rect) -> Monitor {
        Monitor::new("1".into(), true, FRAME, work_area, 2.0)
    }

    #[test]
    fn dock_at_bottom() {
        // Menu bar 33, Dock 70 at the bottom.
        let m = mon(Rect { x: 0.0, y: 33.0, w: 1512.0, h: 879.0 });
        assert_eq!(m.ground_y, 912.0);
        assert_eq!(m.dock, Some(Rect { x: 0.0, y: 912.0, w: 1512.0, h: 70.0 }));
    }

    #[test]
    fn dock_on_left_side() {
        let m = mon(Rect { x: 70.0, y: 33.0, w: 1442.0, h: 949.0 });
        assert_eq!(m.ground_y, 982.0);
        assert_eq!(m.dock, Some(Rect { x: 0.0, y: 33.0, w: 70.0, h: 949.0 }));
    }

    #[test]
    fn hidden_dock_is_no_dock() {
        let m = mon(Rect { x: 0.0, y: 33.0, w: 1512.0, h: 945.0 }); // 4 pt auto-hide inset
        assert_eq!(m.ground_y, 982.0);
        assert_eq!(m.dock, None);
    }
}
