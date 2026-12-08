// Runnable check for the M3 gesture logic: `pnpm exec tsx scripts/interact.check.ts`.
import assert from "node:assert/strict";
import { ClickCounter, Pendulum, Strokes } from "../src/overlay/gestures";

// 1. spam click: 4 clicks within 2 s, not when spread out
const c = new ClickCounter(2000);
assert.deepEqual([0, 400, 900, 1500].map((t) => c.click(t)), [1, 2, 3, 4]);
const slow = new ClickCounter(2000);
assert.ok([0, 800, 1600, 2400, 3200].map((t) => slow.click(t)).every((n) => n < 4), "slow clicks are not spam");
assert.equal(c.click(5000), 1, "window slides");

// 2. petting: back-and-forth strokes count reversals; a straight pass or jitter does not
const s = new Strokes(6);
let t = 0;
for (let i = 0; i < 40; i++) s.feed(100 + i * 3, 50, (t += 16)); // straight pass over the cat
assert.equal(s.count(t, 1500), 0, "a straight pass is not petting");
for (let i = 0; i < 40; i++) s.feed(220 + (i % 2), 50 + (i % 2), (t += 16)); // 1 px tremor
assert.equal(s.count(t, 1500), 0, "tremor is not petting");
const pet = new Strokes(6);
t = 0;
for (let stroke = 0; stroke < 4; stroke++)
  for (let i = 0; i <= 10; i++) pet.feed(stroke % 2 ? 140 - i * 4 : 100 + i * 4, 60, (t += 16)); // 40 px strokes
assert.equal(pet.count(t, 1500), 3, "3 reversals in 4 strokes");
assert.equal(pet.count(t + 5000, 1500), 0, "petting fades when strokes stop");
const vert = new Strokes(6);
for (let stroke = 0; stroke < 3; stroke++) for (let i = 0; i <= 5; i++) vert.feed(80, stroke % 2 ? 130 - i * 6 : 100 + i * 6, (t += 16));
assert.equal(vert.count(t, 1500), 2, "vertical strokes count too");

// 3. pendulum: a shaken hand swings it, it stays bounded, and it damps back to hanging still
const p = new Pendulum();
let peak = 0;
for (let i = 0; i < 120; i++) {
  p.step(1 / 60, (i % 30 < 15 ? 1 : -1) * 400); // violent shaking for 2 s
  assert.ok(Number.isFinite(p.theta) && Math.abs(p.theta) <= p.max + 1e-9, "bounded");
  peak = Math.max(peak, Math.abs(p.theta));
}
assert.ok(peak > 0.3, `shaking swings it (peak ${peak.toFixed(2)})`);
for (let i = 0; i < 60 * 8; i++) p.step(1 / 60, 0);
assert.ok(Math.abs(p.theta) < 0.02 && Math.abs(p.omega) < 0.1, `damps out (theta ${p.theta.toFixed(3)})`);
const q = new Pendulum();
q.step(0.05, 200); // hand accelerates right: the body lags to the left
assert.ok(q.theta < 0, "lags behind the hand");

console.log("interact.check: ok");
