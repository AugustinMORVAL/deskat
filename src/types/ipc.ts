// IPC contract between the overlay (src/overlay/) and the Rust backend (src-tauri/).
// ALL geometry is GLOBAL logical points: origin = top-left of the primary screen, y down
// (same as src-tauri/src/platform/mod.rs). Change only together, on both sides.
//
// One transparent overlay window, label "overlay-<monitorId>", covering the primary monitor.

export interface Rect { x: number; y: number; w: number; h: number }

export interface MonitorInfo {
  id: string; // stable for the session (CGDirectDisplayID as a string)
  primary: boolean;
  frame: Rect; // global
  workArea: Rect; // frame minus Dock / menu bar
  scaleFactor: number;
  groundY: number; // y of the floor: Dock top if the Dock is at the bottom, else frame bottom
  dock: Rect | null;
}

// invoke("overlay_info") -> OverlayInfo
export interface OverlayInfo {
  monitor: MonitorInfo; // the monitor this overlay covers
  monitors: MonitorInfo[];
}
// Event "monitors-changed" (payload MonitorInfo[]): screens or Dock changed.

// ---------- hit testing / click-through ----------
// invoke("set_hit_regions", { regions }) replaces the whole set. The overlay is interactive only
// while the cursor is over an opaque mask pixel of a region (or while capture is on).
export interface HitRegion {
  id: string; // "cat"
  x: number; y: number; // global logical top-left of the drawn cell
  scale: number; // logical points per art pixel
  mirrored: boolean;
  maskW: number; maskH: number;
  mask?: string; // FrameSprite.mask encoding; omitted = keep this id's previous mask
}
// invoke("set_capture", { on }): while on (dragging the cat) the overlay stays interactive.
// Rust forces it off after 10 minutes.

// Event "cursor" (payload CursorPos): global cursor position, up to 60 Hz near the cat, ~4 Hz
// elsewhere, nothing while it is still.
export interface CursorPos { x: number; y: number }

// ---------- tray menu ----------
// Event "menu" (payload MenuAction) for the cat's actions. Rust itself handles hide, size,
// chase, start at login and quit.
export type MenuAction = "come" | "nap" | "wake";

// ---------- settings (owned by Rust's tray, JSON file in the app data dir) ----------
// invoke("load_settings") -> Settings | null ; event "settings-changed" (payload Settings).
export interface Settings {
  size: "small" | "medium" | "large";
  chase: boolean; // waving the mouse near the cat makes it chase the cursor
}
