//! All OS-specific code lives behind `PlatformAdapter` (PLAN.md §1).
//! Coordinates are GLOBAL logical points, origin = top-left of the primary screen, y down.
//! The Windows port is a new impl of this trait, not a rewrite.

// Stub surface (windows, input, camera/mic, permissions) is only consumed from M3 on.
#![allow(dead_code)]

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

#[derive(Debug, Clone, PartialEq)]
pub struct Monitor {
    pub frame: Rect,
    /// Frame minus Dock and menu bar (later: taskbar).
    pub work_area: Rect,
    pub scale_factor: f64,
    pub primary: bool,
}

#[derive(Debug, Clone)]
pub struct WindowInfo {
    pub bounds: Rect,
    /// 0 = frontmost.
    pub z_order: u32,
    pub owner_app: String,
    pub minimized: bool,
    pub full_screen: bool,
}

/// Counts only, never key identities (privacy rule, PLAN.md §6).
#[derive(Debug, Clone, Copy, Default)]
pub struct InputActivity {
    pub keystrokes: u32,
    pub mouse_events: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionKind {
    ScreenRecording,
    Accessibility,
    InputMonitoring,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionStatus {
    Granted,
    Denied,
    Unknown,
}

pub trait PlatformAdapter: Send + Sync {
    /// Must be called on the main thread on macOS (returns empty otherwise).
    fn monitors(&self) -> Vec<Monitor>;
    fn list_windows(&self) -> Vec<WindowInfo>;
    /// Cheap, callable from any thread, no allocation.
    fn cursor_position(&self) -> (f64, f64);
    fn set_click_through(&self, window: &tauri::WebviewWindow, ignore: bool) -> tauri::Result<()>;
    /// Activity since the previous call.
    fn input_activity(&self) -> InputActivity;
    fn camera_or_mic_in_use(&self) -> bool;
    fn permission_status(&self, kind: PermissionKind) -> PermissionStatus;
    fn request_permission(&self, kind: PermissionKind) -> PermissionStatus;
}
