// Needs (PLAN §4.3), personality (§4.4) and the day/night rhythm (§4.5). Pure.
import type { Settings } from "../types/ipc";

export interface Needs { energy: number; hunger: number; affection: number; playfulness: number }
export type Traits = Settings["traits"];
/** What the cat is doing, as far as needs are concerned (derived from the current pose). */
export type Activity = "sleep" | "rest" | "walk" | "run" | "play";

export const NEEDS0: Needs = { energy: 80, hunger: 30, affection: 60, playfulness: 50 };
export const NEUTRAL: Needs = { energy: 60, hunger: 40, affection: 60, playfulness: 50 }; // needsEnabled = false

// Points per hour. Gentle by design: needs only bias behavior scores, there is no sad/broken state.
// Calibration knobs: a nap of ~10 min refills ~10 energy, an hour of zoomies-heavy play empties it.
const RATES: Record<Activity, Needs> = {
  sleep: { energy: 60, hunger: 4, affection: -2, playfulness: 6 },
  rest: { energy: -4, hunger: 5, affection: -4, playfulness: 10 },
  walk: { energy: -10, hunger: 6, affection: -4, playfulness: 4 },
  run: { energy: -60, hunger: 8, affection: -4, playfulness: -20 },
  play: { energy: -120, hunger: 8, affection: -2, playfulness: -150 },
};
const CURSOR_AFFECTION = 20; // per hour while the cursor hangs around the cat (attention)
export const OFFLINE_CAP_H = 8; // offline time counted at most
export const OFFLINE_MAX_DELTA = 30; // and no need moves more than this while the app was closed

const clamp = (v: number) => Math.min(100, Math.max(0, v));
const KEYS = ["energy", "hunger", "affection", "playfulness"] as const;

export function drift(n: Needs, activity: Activity, ms: number, attention: boolean): Needs {
  const h = ms / 3.6e6;
  const r = RATES[activity];
  const out = { ...n };
  for (const k of KEYS) out[k] = clamp(n[k] + (k === "affection" && attention ? CURSOR_AFFECTION : r[k]) * h);
  return out;
}

/** Relaunch (or system wake): the cat mostly slept meanwhile. Time and per-need change are capped. */
export function offline(n: Needs, ms: number): Needs {
  const h = Math.min(Math.max(0, ms) / 3.6e6, OFFLINE_CAP_H);
  const out = { ...n };
  for (const k of KEYS) {
    const d = Math.max(-OFFLINE_MAX_DELTA, Math.min(OFFLINE_MAX_DELTA, RATES.sleep[k] * h));
    out[k] = clamp(n[k] + d);
  }
  return out;
}

/** Restores needs from untrusted saved JSON; anything malformed falls back to defaults. */
export function parseNeeds(v: unknown): Needs {
  const o = (v ?? {}) as Record<string, unknown>;
  const out = { ...NEEDS0 };
  for (const k of KEYS) if (typeof o[k] === "number" && Number.isFinite(o[k])) out[k] = clamp(o[k]);
  return out;
}

export const rollTraits = (rnd = Math.random): Traits => ({ lazy: rnd(), curious: rnd(), clingy: rnd(), chaotic: rnd() });

// Activity by local hour, -1 (sleepy) .. 1 (lively): sleepy early afternoon and late night, most
// active at dawn and dusk (crepuscular), like a real cat.
const DAY = [-0.8, -0.9, -0.9, -0.8, -0.4, 0.3, 0.8, 0.8, 0.4, 0.1, 0, -0.1, -0.3, -0.7, -0.7, -0.4, 0, 0.4, 0.8, 0.9, 0.6, 0.2, -0.2, -0.5];
export function dayActivity(d = new Date()): number {
  const h = d.getHours() + d.getMinutes() / 60;
  const i = Math.floor(h);
  return DAY[i]! + (DAY[(i + 1) % 24]! - DAY[i]!) * (h - i);
}
