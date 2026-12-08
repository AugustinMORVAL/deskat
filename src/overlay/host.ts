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
const params = new URLSearchParams(location.search);
const fakeMonitor = (w = innerWidth): MonitorInfo => {
  const frame = { x: 0, y: 0, w, h: innerHeight };
  const dock = { x: Math.round(w * 0.15), y: innerHeight - 70, w: Math.round(w * 0.7), h: 70 };
  return { id: "browser", primary: true, frame, workArea: { ...frame, h: dock.y }, scaleFactor: devicePixelRatio, groundY: dock.y, dock };
};
// ?mon2: the tab split into two screens (a 30 px gap, the right one shorter, no Dock), all drawn by this page.
const fakeMonitors = (): MonitorInfo[] => {
  if (!params.has("mon2")) return [fakeMonitor()];
  const w1 = Math.round(innerWidth * 0.62);
  const frame = { x: w1 + 30, y: 90, w: innerWidth - w1 - 30, h: innerHeight - 150 };
  return [fakeMonitor(w1), { id: "browser-2", primary: false, frame, workArea: frame, scaleFactor: devicePixelRatio, groundY: frame.y + frame.h, dock: null }];
};
if (!inTauri) {
  addEventListener("mousemove", (e) => emitLocal("cursor", { x: e.clientX, y: e.clientY }));
  addEventListener("resize", () => emitLocal("monitors-changed", fakeMonitors()));
  if (params.has("debug")) fakeWindows();
}

/** Browser ?debug: fake windows sent as "world" snapshots at 4 Hz like Rust. Drag a title bar to move (click = to front), the red dot minimizes for 4 s. */
function fakeWindows() {
  const layer = document.createElement("div");
  layer.style.cssText = "position:fixed;inset:0;z-index:0";
  document.body.prepend(layer);
  const W = innerWidth;
  const H = innerHeight;
  const wins = [
    { id: 101, x: 0.22 * W, y: 0.3 * H, w: 0.3 * W, h: 0.3 * H },
    { id: 102, x: 0.4 * W, y: 0.48 * H, w: 0.22 * W, h: 0.28 * H },
    { id: 103, x: 0.05 * W, y: 0.62 * H, w: 0.18 * W, h: 0.2 * H },
  ].map((r) => ({ ...r, hidden: false, el: document.createElement("div") }));
  let order = wins.map((w) => w.id); // front to back
  const paint = () =>
    wins.forEach((w) => {
      w.el.style.cssText = `position:absolute;left:${w.x}px;top:${w.y}px;width:${w.w}px;height:${w.h}px;background:#e5e9f0;border-radius:8px;box-shadow:0 8px 24px #0006;z-index:${10 - order.indexOf(w.id)};display:${w.hidden ? "none" : "block"}`;
    });
  for (const w of wins) {
    const bar = document.createElement("div");
    bar.style.cssText = "height:24px;background:#cfd6e2;border-radius:8px 8px 0 0;cursor:move";
    const dot = document.createElement("div");
    dot.style.cssText = "width:12px;height:12px;border-radius:6px;background:#ec5f5d;margin:6px 8px;cursor:pointer";
    dot.onpointerdown = (e) => e.stopPropagation();
    dot.onclick = () => {
      w.hidden = true;
      paint();
      setTimeout(() => ((w.hidden = false), paint()), 4000);
    };
    bar.onpointerdown = (e) => {
      order = [w.id, ...order.filter((id) => id !== w.id)];
      paint();
      bar.setPointerCapture(e.pointerId);
      const [ox, oy] = [e.clientX - w.x, e.clientY - w.y];
      bar.onpointermove = (m) => ((w.x = m.clientX - ox), (w.y = m.clientY - oy), paint());
      bar.onpointerup = () => (bar.onpointermove = null);
    };
    bar.appendChild(dot);
    w.el.appendChild(bar);
    layer.appendChild(w.el);
  }
  paint();
  let last = "";
  setInterval(() => {
    const windows = order.flatMap((id) => wins.filter((w) => w.id === id && !w.hidden)).map((w, z) => ({ id: w.id, z, owner: "Fake", fullScreen: false, bounds: { x: w.x, y: w.y, w: w.w, h: w.h } }));
    const key = JSON.stringify(windows);
    if (key !== last) emitLocal("world", { windows, windowsPermission: "granted", fullScreenMonitors: [], meeting: false });
    last = key;
  }, 250);
}
const local = (key: string) => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
  } catch {
    return null;
  }
};

// ---------- API ----------
const captures = new Set<string>(); // owners currently needing capture (cat drag, toy drag, ...)

export const host = {
  overlayInfo: async (): Promise<OverlayInfo> => {
    if (!inTauri) return { monitor: fakeMonitors()[0]!, monitors: fakeMonitors() };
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
  /** Capture is on while any owner wants it: one releasing never cuts another's drag short. */
  setCapture(owner: string, on: boolean) {
    const was = captures.size > 0;
    if (on) captures.add(owner);
    else captures.delete(owner);
    if (inTauri && was !== captures.size > 0) void call("set_capture", { on: !was });
  },
  setMenuState(laser: boolean, paused: boolean) {
    if (inTauri) void call("set_menu_state", { laser, paused });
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
