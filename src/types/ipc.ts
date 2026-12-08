// IPC contract v2 between the frontend (src/overlay/, src/settings/) and the Rust backend (src-tauri/).
// ALL geometry is GLOBAL logical points: origin = top-left of the primary screen, y down
// (same as src-tauri/src/platform/mod.rs). Change only together, on both sides.
//
// Windows:
// - One transparent overlay window per monitor, label "overlay-<monitorId>". The overlay on the
//   PRIMARY monitor runs the simulation (cat brain, toys, physics) and draws what is on its monitor.
//   The other overlays are dumb renderers: they draw the DrawList the primary sends them
//   (event "draw", see below). Each overlay covers its monitor's full frame.
// - "settings": a normal window (settings.html), opened from the tray menu.

export interface Rect { x: number; y: number; w: number; h: number }

export interface MonitorInfo {
  id: string; // stable for the session (CGDirectDisplayID as a string)
  primary: boolean;
  frame: Rect; // global
  workArea: Rect; // frame minus Dock / menu bar
  scaleFactor: number;
  // y of the floor on this monitor: Dock top if the Dock is visible at this monitor's bottom edge,
  // else frame bottom (frame.y + frame.h). Global.
  groundY: number;
  dock: Rect | null; // Dock bounds when visible on this monitor (any edge), else null
}

// invoke("overlay_info") -> OverlayInfo  (answers for the calling overlay window)
export interface OverlayInfo {
  monitor: MonitorInfo; // the monitor this overlay covers
  monitors: MonitorInfo[]; // all monitors
}
// Event "monitors-changed" (payload MonitorInfo[]): screens added/removed/moved, Dock moved/resized.
// Rust creates/destroys/repositions overlay windows accordingly before emitting it.

// ---------- hit testing / click-through ----------
// invoke("set_hit_regions", { regions }) : replaces the whole set (send only when something
// changed). An overlay is interactive only while the cursor is over an opaque mask pixel of some
// region (or while capture is on).
export interface HitRegion {
  id: string; // "cat", "yarn", "box", "bowl", "knick-<n>", ...
  x: number; y: number; // global logical top-left of the drawn cell
  scale: number; // logical points per art pixel (zoom / devicePixelRatio of that monitor)
  mirrored: boolean;
  maskW: number; maskH: number;
  mask?: string; // FrameSprite.mask encoding; omitted = keep this id's previous mask
}
// invoke("set_capture", { on }) : while on (dragging the cat, laser pointer mode), the overlay under
// the cursor stays interactive regardless of masks. Rust forces it off after 10 minutes.

// Event "cursor" (payload CursorPos): global cursor position, emitted by Rust to the primary
// overlay at up to 60 Hz while the cursor moves (nothing while it is still). Lets the cat react to
// a cursor that is not over it.
export interface CursorPos { x: number; y: number }

// ---------- multi-monitor rendering ----------
// The primary overlay sends event "draw" to a secondary overlay (emitTo its label) whenever what
// is visible on that monitor changes; an empty list clears it.
export interface DrawItem {
  sheet: "character" | "object" | "effect";
  key: string; // character id ("iris"), object id ("yarn"...) or effect id ("heart"...)
  frame: { x: number; y: number; w: number; h: number }; // rect in that sheet's image (sprites.json)
  x: number; y: number; // global logical top-left
  scale: number; // logical px per art px
  mirrored: boolean;
  alpha?: number;
  rotation?: number; // radians, about the item's centre
}
export interface DrawList { items: DrawItem[] }

// ---------- world (Rust emits "world" ~4 Hz, only when something changed) ----------
export interface WorldWindow {
  id: number; // CGWindowID
  bounds: Rect; // global
  z: number; // 0 = frontmost
  owner: string; // app name
  fullScreen: boolean;
}
export interface WorldSnapshot {
  // Visible, on-screen, normal-layer windows of other apps (never our own), front to back.
  // Empty when windowsPermission != "granted": degrade to Dock + screen bottoms.
  windows: WorldWindow[];
  windowsPermission: PermissionState;
  fullScreenMonitors: string[]; // monitor ids currently showing a full-screen app
  meeting: boolean; // camera or microphone in use by any app
}

// ---------- input activity (privacy: counts only, never which keys) ----------
// Event "input-activity" (payload InputActivity) every 1 s. Not emitted at all when Input
// Monitoring is not granted (feature silently off). Never logged or stored.
export interface InputActivity { keysPerSec: number; mousePerSec: number; idleSec: number }

// ---------- permissions ----------
export type PermissionKind = "screenRecording" | "accessibility" | "inputMonitoring";
export type PermissionState = "granted" | "denied" | "unknown";
// invoke("permissions") -> Record<PermissionKind, PermissionState>
// invoke("request_permission", { kind }) -> PermissionState  (prompts if the OS allows)
// invoke("open_permission_settings", { kind }) : opens the matching System Settings pane

// ---------- tray menu ----------
// Event "menu" (payload MenuAction) sent to the primary overlay. Rust itself also handles
// "pause" (hide/show all overlays), "settings" (open/focus the settings window) and "quit"
// (emits, waits up to 500 ms for invoke("ready_to_quit"), then exits) so the frontend can save.
export type MenuAction =
  | "feed" | "yarn" | "box" | "laser" | "summon" | "nap" | "pause" | "settings" | "quit";
// invoke("set_menu_state", { laser: boolean, paused: boolean }) : check marks in the tray menu.

// ---------- persistence (JSON files in the app data dir; Rust treats contents as opaque) ----------
// invoke("load_state") -> unknown | null ; invoke("save_state", { state })
// invoke("load_settings") -> Settings | null ; invoke("save_settings", { settings })
// save_settings broadcasts event "settings-changed" (payload Settings) to every window and applies
// launchAtLogin itself. invoke("reset_state") deletes the saved cat state and emits "reset".
export interface Settings {
  zoom: 1 | 2 | 3; // integer, art px -> physical px multiplier (default 1)
  speed: number; // movement speed multiplier 0.5..2 (default 1)
  traits: { lazy: number; curious: number; clingy: number; chaotic: number }; // 0..1
  needsEnabled: boolean;
  features: {
    cursorGames: boolean; // swats, chases and stalks the cursor
    windowWalking: boolean;
  };
  // Extras, all off by default (Settings > Add-ons). Their tray items are greyed out while off.
  addons: {
    typing: boolean; // watches you type, naps when you are idle (needs Input Monitoring)
    laser: boolean; // tray "Laser pointer"
    toys: boolean; // tray "Feed", "Throw yarn ball", "Bring box"
    knickKnacks: boolean; // things on window tops to knock off
    multiMonitor: boolean; // roams every screen (else the primary one)
  };
  sound: { enabled: boolean; volume: number }; // default off, volume 0..1
  launchAtLogin: boolean;
}
