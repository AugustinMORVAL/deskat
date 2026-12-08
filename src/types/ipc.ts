// IPC contract between the overlay frontend (src/overlay/) and the Rust backend (src-tauri/).
// All geometry is in LOGICAL points, relative to the overlay window's top-left corner
// (the overlay window covers exactly one monitor's full frame). Change only together.

export interface Rect { x: number; y: number; w: number; h: number }

// invoke("overlay_info") -> OverlayInfo
export interface OverlayInfo {
  monitor: { frame: Rect; workArea: Rect; scaleFactor: number }; // window-local; frame.x/y = 0
  // y of the surface the cat walks on: top edge of the Dock if it is at the bottom and visible,
  // else the bottom of the screen (frame.h). Window-local logical points.
  groundY: number;
}

// invoke("set_hit_region", { region }) ; region = null => fully click-through.
// Sent by the frontend whenever the displayed frame, position, scale or mirroring changes.
export interface HitRegion {
  x: number; y: number; // window-local logical top-left of the drawn cell
  scale: number; // logical points per art pixel (float: zoom / devicePixelRatio, e.g. 0.5 on Retina at 1x)
  mirrored: boolean; // mask must be read flipped horizontally
  maskW: number; maskH: number; // mask size in art pixels (181x181 for the cat)
  mask?: string; // FrameSprite.mask encoding (see src/types/assets.ts); omitted = keep the previous mask
}

// Event "overlay-changed" (payload OverlayInfo): emitted when the Dock or screen geometry changes.
