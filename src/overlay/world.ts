// What the cat lives on and reacts to. M2: one platform per monitor (its ground: Dock top or screen
// bottom). M4 replaces `platformUnder` with window tops from the "world" event, adds toys.
import type { MonitorInfo } from "../types/ipc";
import type { Platform, Toy } from "./brain";

export const world = {
  monitors: [] as MonitorInfo[],
  cursor: null as { x: number; y: number; t: number } | null, // last global cursor position + when
  toys: [] as Toy[], // M4: yarn, box, bowl, knick-knacks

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
  /** The highest walkable surface at or below the feet. M2: the ground of the monitor under them. */
  platformUnder(x: number, y: number, monitorId: string): Platform | null {
    const m = this.monitor(monitorId) ?? this.monitorAt(x, y - 1);
    return m ? { id: `ground-${m.id}`, y: m.groundY, x0: m.frame.x, x1: m.frame.x + m.frame.w, monitorId: m.id } : null;
  },
};
