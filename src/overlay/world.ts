// What the cat lives on and reacts to: monitors, the window list ("world" event, ~4 Hz) turned into
// platforms (platforms.ts), the cursor, and the toys (toys.ts keeps them in `toys`).
import type { MonitorInfo, PermissionState, Rect, WorldSnapshot, WorldWindow } from "../types/ipc";
import type { Platform, Toy } from "./brain";
import { buildPlatforms, platformUnder, type Plat } from "./platforms";

const INTERP_MS = 250; // windows glide between 4 Hz snapshots (riding stays smooth)

export const world = {
  monitors: [] as MonitorInfo[],
  cursor: null as { x: number; y: number; t: number } | null, // last global cursor position + when
  toys: [] as Toy[], // yarn, box, bowl, knick-knacks (toys.ts)
  windows: [] as WorldWindow[], // latest snapshot, front to back
  windowsPermission: "unknown" as PermissionState,
  fullScreen: [] as string[], // monitor ids showing a full-screen app (M5)
  meeting: false, // camera or microphone in use (M5)
  paused: false, // tray "Pause": the simulation loop is stopped (main.ts)
  features: { windowWalking: true, multiMonitor: true }, // from Settings, set every step
  platforms: [] as Plat[],
  edgeSlack: 0, // logical px floors/Docks extend past their ends (a behavior walking offscreen to peek)
  shown: new Map<number, Rect>(), // interpolated window bounds
  _from: new Map<number, Rect>(),
  _t0: -Infinity,
  _key: "",

  monitor(id: string): MonitorInfo | undefined {
    return this.monitors.find((m) => m.id === id);
  },
  primary(): MonitorInfo {
    return this.monitors.find((m) => m.primary) ?? this.monitors[0]!;
  },
  /** Monitor whose frame contains the point, else the nearest one. */
  monitorAt(x: number, y: number): MonitorInfo {
    let best = this.primary();
    let bestD = Infinity;
    for (const m of this.monitors) {
      const f = m.frame;
      const dx = Math.max(f.x - x, 0, x - (f.x + f.w));
      const dy = Math.max(f.y - y, 0, y - (f.y + f.h));
      const d = dx * dx + dy * dy;
      if (d < bestD) [best, bestD] = [m, d];
    }
    return best;
  },
  /** Whether a point is on some monitor. */
  onScreen(x: number, y: number): boolean {
    return this.monitors.some((m) => x >= m.frame.x && x < m.frame.x + m.frame.w && y >= m.frame.y && y < m.frame.y + m.frame.h);
  },

  setSnapshot(s: WorldSnapshot, now: number) {
    this._from = new Map([...this.shown]);
    this.windows = s.windows;
    this.windowsPermission = s.windowsPermission;
    this.fullScreen = s.fullScreenMonitors ?? [];
    this.meeting = !!s.meeting;
    this._t0 = now;
    this._key = "";
  },
  /** Interpolates window bounds and rebuilds platforms when something changed; true while windows glide. */
  update(now: number): boolean {
    const k = Math.min(1, (now - this._t0) / INTERP_MS);
    const key = `${this.monitors.map((m) => `${m.id}${JSON.stringify(m.frame)}${JSON.stringify(m.dock)}`).join()}|${this.features.windowWalking}${this.features.multiMonitor}`;
    if (k >= 1 && key === this._key) return false;
    this._key = k >= 1 ? key : "";
    const shown = new Map<number, Rect>();
    const wins = this.windows.map((w) => {
      const a = this._from.get(w.id) ?? w.bounds;
      const b = w.bounds;
      const r = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k };
      shown.set(w.id, r);
      return { ...w, bounds: r };
    });
    this.shown = shown;
    const mons = this.features.multiMonitor ? this.monitors : this.monitors.filter((m) => m === this.primary());
    this.platforms = buildPlatforms(mons, this.features.windowWalking ? wins : []);
    return k < 1;
  },
  /** The highest walkable surface at or below the feet (`monitorId` kept for callers; platforms span all monitors). */
  platformUnder(x: number, y: number, _monitorId?: string): Platform | null {
    if (!this.platforms.length) this.update(performance.now());
    return platformUnder(this.platforms, x, y, this.edgeSlack);
  },
};
