// Typing reactions input (PLAN §6). PRIVACY: only per-second counts from Rust ("input-activity"),
// kept in memory for a few seconds, never logged or stored. No events at all = feature silently off.
import type { InputActivity } from "../types/ipc";

const STEADY_KPS = 2; // keys/s that count as "typing"
const STEADY_SECS = 5; // ...for this many of the last HISTORY seconds
const HISTORY = 8;
const BURST_KPS = 6; // a sudden burst: this many keys/s right after...
const QUIET_KPS = 0.5; // ...a quiet spell (mean of the previous 3 s)

export const typing = { seen: false, steady: false, idleSec: 0 };

const recent: number[] = []; // keysPerSec of the last HISTORY seconds, nothing else

/** Feeds one "input-activity" sample; returns true on a sudden burst. */
export function onActivity(a: InputActivity): boolean {
  const prev = recent.slice(-3);
  recent.push(a.keysPerSec);
  if (recent.length > HISTORY) recent.shift();
  typing.seen = true;
  typing.idleSec = a.idleSec;
  typing.steady = recent.filter((k) => k >= STEADY_KPS).length >= STEADY_SECS;
  return prev.length === 3 && prev.reduce((s, k) => s + k, 0) / 3 < QUIET_KPS && a.keysPerSec >= BURST_KPS;
}
