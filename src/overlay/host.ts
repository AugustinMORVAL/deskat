// The overlay's link to Rust (IPC contract v2, src/types/ipc.ts), or a plain-browser fallback for
// debugging in Chrome: one fake monitor = the tab, mouse moves as "cursor" events, localStorage.
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { DrawList, HitRegion, MonitorInfo, OverlayInfo, Settings } from "../types/ipc";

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
  const dock = { x: Math.round(innerWidth * 0.15), y: innerHeight - 70, w: Math.round(innerWidth * 0.7), h: 70 };
  return { id: "browser", primary: true, frame, workArea: { ...frame, h: dock.y }, scaleFactor: devicePixelRatio, groundY: dock.y, dock };
};
if (!inTauri) {
  addEventListener("mousemove", (e) => emitLocal("cursor", { x: e.clientX, y: e.clientY }));
  addEventListener("resize", () => emitLocal("monitors-changed", [fakeMonitor()]));
}
const local = (key: string) => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
  } catch {
    return null;
  }
};

// ---------- API ----------
export const host = {
  overlayInfo: async (): Promise<OverlayInfo> => {
    if (!inTauri) return { monitor: fakeMonitor(), monitors: [fakeMonitor()] };
    return invoke<OverlayInfo>("overlay_info"); // no fallback: without it the overlay cannot work
  },

  /** Listens to backend events (global or targeted at this webview). */
  on<T>(event: string, cb: (payload: T) => void) {
    if (inTauri) void getCurrentWebviewWindow().listen<T>(event, (e) => cb(e.payload));
    else bus.addEventListener(event, (e) => cb((e as CustomEvent<T>).detail));
  },
  /** Browser only: simulate a backend event (debug panel: menu actions). */
  emitLocal,

  setHitRegions(regions: HitRegion[]) {
    if (inTauri) void call("set_hit_regions", { regions });
  },
  emitDraw(monitorId: string, list: DrawList) {
    if (inTauri) emitTo(`overlay-${monitorId}`, "draw", list).catch((e) => console.error("draw", e));
  },

  loadState: async (): Promise<unknown> => (inTauri ? call<unknown>("load_state") : local("deskat.state")),
  async saveState(state: unknown) {
    if (inTauri) await call("save_state", { state });
    else localStorage.setItem("deskat.state", JSON.stringify(state));
  },
  loadSettings: async (): Promise<Settings | null> => (inTauri ? call<Settings>("load_settings") : (local("deskat.settings") as Settings | null)),
  async saveSettings(settings: Settings) {
    if (inTauri) return void (await call("save_settings", { settings })); // Rust broadcasts "settings-changed"
    localStorage.setItem("deskat.settings", JSON.stringify(settings));
    emitLocal("settings-changed", settings);
  },
  readyToQuit() {
    if (inTauri) void call("ready_to_quit");
  },
};
