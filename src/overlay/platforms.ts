// Walkable surfaces (PLAN §5.1) from the monitors and the window list, plus jump geometry. Pure (no
// DOM): used by world.ts, toys.ts, behaviors-m4.ts and scripts/world.check.ts. Global logical px.
import type { MonitorInfo, WorldWindow } from "../types/ipc";
import type { Platform } from "./brain";

/** A platform; `winId` = the window whose top edge it is (floors and Docks have none). */
export interface Plat extends Platform { winId?: number }
export type Span = [number, number];

export const MIN_SPAN = 100; // logical px: shorter visible edges are not walkable (the cat must fit)
const HEADROOM = 40; // window tops closer than this below the work area top (maximized windows) are skipped

/** The parts of `span` not covered by any of `cuts`. */
export function subtract(span: Span, cuts: readonly Span[]): Span[] {
  let out: Span[] = span[1] > span[0] ? [span] : [];
  for (const [c0, c1] of cuts)
    out = out.flatMap(([a, b]): Span[] => (c1 <= a || c0 >= b ? [[a, b]] : [...(c0 > a ? [[a, c0] as Span] : []), ...(c1 < b ? [[c1, b] as Span] : [])]));
  return out;
}

const bottomDock = (m: MonitorInfo) => (m.dock && m.dock.y + m.dock.h >= m.frame.y + m.frame.h - 1 && m.dock.w > m.dock.h ? m.dock : null);

/**
 * Floors (screen bottoms minus a bottom Dock), Dock tops, and the visible parts of window top edges:
 * a window's top edge is cut wherever a window in front of it (lower z) or a Dock covers that line.
 * Split per monitor, then collinear touching pieces are merged (side-by-side screens share a floor).
 */
export function buildPlatforms(monitors: readonly MonitorInfo[], windows: readonly WorldWindow[]): Plat[] {
  const out: Plat[] = [];
  const add = (id: string, y: number, span: Span, cuts: Span[], winId?: number) => {
    for (const m of monitors) {
      const f = m.frame;
      if (y <= f.y || y > f.y + f.h) continue;
      if (winId !== undefined && y < m.workArea.y + HEADROOM) continue;
      for (const [a, b] of subtract([Math.max(span[0], f.x), Math.min(span[1], f.x + f.w)], cuts))
        if (b - a >= MIN_SPAN) out.push({ id: `${id}:${Math.round(a)}`, y, x0: a, x1: b, monitorId: m.id, ...(winId !== undefined ? { winId } : {}) });
    }
  };
  for (const m of monitors) {
    const f = m.frame;
    const d = bottomDock(m);
    add(`floor-${m.id}`, f.y + f.h, [f.x, f.x + f.w], d ? [[d.x, d.x + d.w]] : []);
    if (d) add(`dock-${m.id}`, d.y, [d.x, d.x + d.w], []);
  }
  const docks = monitors.flatMap((m) => (m.dock ? [m.dock] : []));
  const front = [...windows].sort((a, b) => a.z - b.z);
  front.forEach((w, i) => {
    if (w.fullScreen) return;
    const y = w.bounds.y;
    const cuts = [...front.slice(0, i).map((o) => o.bounds), ...docks].filter((r) => r.y <= y && y < r.y + r.h).map((r): Span => [r.x, r.x + r.w]);
    add(`win-${w.id}`, y, [w.bounds.x, w.bounds.x + w.bounds.w], cuts, w.id);
  });
  out.sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const merged: Plat[] = [];
  for (const p of out) {
    const q = merged.at(-1);
    if (q && Math.abs(q.y - p.y) < 0.5 && q.winId === p.winId && p.x0 <= q.x1 + 1) q.x1 = Math.max(q.x1, p.x1);
    else merged.push({ ...p });
  }
  return merged;
}

/**
 * The highest platform at or below the feet (y down: smallest p.y >= y). `slack` widens floors and
 * Docks (never window tops) so the cat can walk past a screen edge to hide and peek.
 */
export function platformUnder(plats: readonly Plat[], x: number, y: number, slack = 0): Plat | null {
  let best: Plat | null = null;
  for (const p of plats) {
    const s = p.winId === undefined ? slack : 0;
    if (p.y >= y - 1 && x >= p.x0 - s && x <= p.x1 + s && (!best || p.y < best.y)) best = p;
  }
  return best;
}

/** Launch velocity for a parabolic jump from (x0, y0) to (tx, ty) whose apex is `apexH` above the higher end. */
export function launch(x0: number, y0: number, tx: number, ty: number, g: number, apexH: number) {
  const apex = Math.min(y0, ty) - apexH;
  const vy0 = Math.sqrt(2 * g * (y0 - apex));
  const t = vy0 / g + Math.sqrt((2 * (ty - apex)) / g);
  return { vx: (tx - x0) / t, vy: -vy0, t };
}

// Jump reach in art px (times the cat's unit). Calibration knobs.
export const JUMP = { up: 420, down: 2400, dx: 340 };

export interface JumpTarget { p: Plat; sx: number; tx: number; ty: number } // take off at sx, land at (tx, ty)

/**
 * Platforms the cat can jump to from its platform `cur`, standing at (x, y). The cell is `cellL`/`cellR` art
 * px left/right of the feet and must fit on the target. Drops land beyond the ends of `cur` (else the cat
 * would come down on `cur` again).
 */
export function reachable(plats: readonly Plat[], cur: Plat | null, x: number, y: number, unit: number, cellL: number, cellR: number): JumpTarget[] {
  const out: JumpTarget[] = [];
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const [clo, chi] = cur ? [cur.x0 + cellL * unit, cur.x1 - cellR * unit] : [x, x];
  if (clo > chi) return out;
  for (const p of plats) {
    if (cur && p.id === cur.id) continue;
    const rise = y - p.y;
    if (rise > JUMP.up * unit || -rise > JUMP.down * unit) continue;
    const lo = p.x0 + cellL * unit;
    const hi = p.x1 - cellR * unit;
    const ranges: Span[] = lo > hi ? [] : p.y > y + 1 && cur ? subtract([lo, hi], [[cur.x0 - 4, cur.x1 + 4]]) : [[lo, hi]];
    for (const [a, b] of ranges) {
      const tx = clamp(clamp(x, clo, chi), a, b);
      const sx = clamp(tx, clo, chi);
      if (Math.abs(tx - sx) <= JUMP.dx * unit) out.push({ p, sx, tx, ty: p.y });
    }
  }
  return out;
}
