// Runnable check for the M2 brain logic: `pnpm exec tsx scripts/brain.check.ts`.
import assert from "node:assert/strict";
import animationsJson from "../src/data/animations.json";
import { Brain, PRIORITY, behaviors, select, type Behavior, type CatApi, type Ctx } from "../src/overlay/brain";
import "../src/overlay/behaviors";
import { CORE } from "../src/overlay/core";
import { findPath } from "../src/overlay/graph";
import { NEEDS0, OFFLINE_CAP_H, OFFLINE_MAX_DELTA, drift, offline, type Activity, type Needs } from "../src/overlay/needs";
import { Player, type PlayClip } from "../src/overlay/player";
import type { AnimationsFile } from "../src/types/assets";

const defs = new Map((animationsJson as AnimationsFile).animations.map((d) => [d.id, d]));
const edges = (id: string) => defs.get(id)?.transitions;

// 1. transition paths
assert.deepEqual(findPath(edges, "idle", "sleep"), ["idle", "stand_to_sit", "sit", "lie_down_to_sleep", "sleep"]);
assert.deepEqual(findPath(edges, "sleep", "walk"), ["sleep", "stretch", "walk"]);
for (const id of defs.keys()) {
  assert.ok(findPath(edges, "idle", id), `idle -> ${id} unreachable`);
  assert.ok(findPath(edges, id, "idle"), `${id} -> idle unreachable`);
}

// 2. the player finishes one-shots along the route and preempts on demand
const clips = new Map<string, PlayClip>(
  [...defs.values()].map((d) => [d.id, { id: d.id, def: d, durations: d.durations ?? Array(d.frames).fill(1000 / (d.fps ?? 8)), loop: d.playback === "loop", events: Array.from({ length: d.frames }, () => []) }]),
);
const p = new Player(clips, "idle");
const seen: string[] = [];
p.goTo("sleep");
for (let t = 0; t < 20_000 && !p.at("sleep"); t += 16) {
  if (seen.at(-1) !== p.clip.id) seen.push(p.clip.id);
  p.update(16);
}
assert.ok(p.at("sleep"));
assert.deepEqual(seen, ["stand_to_sit", "lie_down_to_sleep"]); // idle and sit (loops) are left at once
// sleep -> stretch -> idle -> tail_chase (core: tail_chase is off, so -> stand_to_sit -> sit -> sit_swat)
const [to, next] = CORE ? ["sit_swat", "stand_to_sit"] : ["tail_chase", "tail_chase"];
p.goTo(to);
assert.equal(p.clip.id, "stretch");
p.update(100);
assert.equal(p.clip.id, "stretch", "one-shot must finish first");
p.preempt();
assert.equal(p.clip.id, next, "preempt leaves the one-shot (idle is a loop, passed through)");

// 3. selector: never the same non-loop behavior twice in a row
let last = "";
const rnd = () => Math.random();
const ctx = (): Ctx => ({
  now: 0,
  needs: { energy: rnd() * 100, hunger: rnd() * 100, affection: rnd() * 100, playfulness: rnd() * 100 },
  traits: { lazy: rnd(), curious: rnd(), clingy: rnd(), chaotic: rnd() },
  day: rnd() * 2 - 1,
  cursor: rnd() < 0.5 ? { x: 0, y: 0, dist: rnd() * 800, idleMs: 0 } : null,
  platform: null,
  toys: [],
  activity: "rest",
});
const picked = new Set<string>();
for (let i = 0; i < 1000; i++) {
  const b = select(behaviors, ctx(), last);
  assert.ok(b, "something is always available");
  assert.ok(b.loop || b.id !== last, `non-loop ${b.id} repeated`);
  picked.add(b.id);
  last = b.id;
}
assert.ok(picked.size >= (CORE ? 6 : 8), `variety: only ${[...picked].join(",")}`);

// 4. needs stay in 0..100; offline decay is capped
let n: Needs = { ...NEEDS0 };
const acts: Activity[] = ["sleep", "rest", "walk", "run", "play"];
for (let i = 0; i < 10_000; i++) {
  n = drift(n, acts[i % 5]!, rnd() * 120_000, rnd() < 0.5);
  for (const v of Object.values(n)) assert.ok(v >= 0 && v <= 100, `need out of range: ${v}`);
}
const week = offline(NEEDS0, 7 * 24 * 3.6e6);
assert.deepEqual(week, offline(NEEDS0, OFFLINE_CAP_H * 3.6e6), "offline time is capped");
for (const k of Object.keys(NEEDS0) as (keyof Needs)[]) assert.ok(Math.abs(week[k] - NEEDS0[k]) <= OFFLINE_MAX_DELTA, `${k} moved too much offline`);
assert.deepEqual(offline(NEEDS0, -5000), NEEDS0, "clock going backwards changes nothing");

// 5. M5 quiet (full-screen / meeting) outranks clicks and menu actions; only a drag beats it
const idle = (id: string): Behavior => ({ id, score: () => 0, *run() { yield { until: () => false }; } });
const brain = new Brain({} as CatApi, ctx(), () => {}, () => {}, []);
const quiet = idle("meeting_nap");
assert.ok(brain.interrupt(quiet, PRIORITY.QUIET));
assert.equal(brain.interrupt(idle("click"), PRIORITY.USER), false, "a click must not wake it in a meeting");
assert.equal(brain.current?.b, quiet);
assert.ok(brain.interrupt(idle("dragged"), PRIORITY.DRAG), "picking it up still works");

console.log(`brain.check ok: ${picked.size} behaviors picked over 1000 ticks`);
