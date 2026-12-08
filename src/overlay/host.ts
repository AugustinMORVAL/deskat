// The overlay's link to Rust (src/types/ipc.ts), or a plain-browser fallback for debugging in
// Chrome: one fake monitor = the tab, mouse moves as "cursor" events, settings in localStorage.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { HitRegion, MonitorInfo, OverlayInfo, Settings } from "../types/ipc";

export const inTauri = "__TAURI_INTERNALS__" in window;

const call = <T>(cmd: string, args?: Record<string, unknown>) =>
  invoke<T>(cmd, args).catch((e) => {
    console.error(cmd, e);
    return null;
  });

// ---------- browser fallback ----------
const bus = new EventTarget();
const emitLocal = (event: string, payload: unknown) => bus.dispatchEvent(new CustomEvent(event, { detail: payload }));
const fakeMonitor = (): MonitorInfo => {
  const frame = { x: 0, y: 0, w: innerWidth, h: innerHeight };
  const dock = { x: 0, y: innerHeight - 70, w: innerWidth, h: 70 };
  return { id: "browser", primary: true, frame, workArea: { ...frame, h: dock.y }, scaleFactor: devicePixelRatio, groundY: dock.y, dock };
};
if (!inTauri) {
  addEventListener("mousemove", (e) => emitLocal("cursor", { x: e.clientX, y: e.clientY }));
  addEventListener("resize", () => emitLocal("monitors-changed", [fakeMonitor()]));
}

export const host = {
  overlayInfo: async (): Promise<OverlayInfo> => {
    if (!inTauri) return { monitor: fakeMonitor(), monitors: [fakeMonitor()] };
    return invoke<OverlayInfo>("overlay_info"); // no fallback: without it the overlay cannot work
  },
  on<T>(event: string, cb: (payload: T) => void) {
    if (inTauri) void getCurrentWebviewWindow().listen<T>(event, (e) => cb(e.payload));
    else bus.addEventListener(event, (e) => cb((e as CustomEvent<T>).detail));
  },
  setHitRegions(regions: HitRegion[]) {
    if (inTauri) void call("set_hit_regions", { regions });
  },
  setCapture(on: boolean) {
    if (inTauri) void call("set_capture", { on });
  },
  loadSettings: async (): Promise<Partial<Settings> | null> => (inTauri ? call<Settings>("load_settings") : null),
};
