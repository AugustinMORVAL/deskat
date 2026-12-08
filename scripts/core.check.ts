// The cat's core loop: `pnpm exec tsx scripts/core.check.ts`.
// (1) every animation reaches every other through the transition graph; (2) walks end on one of the
// 2 gait frames closest to idle; (3) 2000 brain ticks of the real brain + body + M2/M3 behaviors, with
// random user interrupts (click, spam, swat, chase, pet, drag and throw, nap, and the laser/typing
// add-ons): only core animations play, every behavior chains straight into the next (no idle gap), and
// the main reactions all run.
import assert from "node:assert/strict";
import animationsJson from "../src/data/animations.json";
import { fallBehavior, napNow } from "../src/overlay/behaviors";
import { M3, m3 } from "../src/overlay/behaviors-m3";
import { Brain, PRIORITY, behaviors, type Behavior, type Ctx, type Platform } from "../src/overlay/brain";
import { Cat } from "../src/overlay/cat";
import type { Clip } from "../src/overlay/clips";
import { CORE_ANIMS, animOn } from "../src/overlay/core";
import { laser } from "../src/overlay/laser";
import { Player } from "../src/overlay/player";
import { typing } from "../src/overlay/typing";
import { world } from "../src/overlay/world";
import type { AnimationsFile } from "../src/types/assets";

let T = 0; // simulated clock: behaviors read performance.now()
Object.defineProperty(performance, "now", { value: () => T, configurable: true });

const defs = (animationsJson as AnimationsFile).animations;
const GAIT = [0, 3]; // pretend these are the 2 frames closest to idle
const lib = new Map<string, Clip>(
  defs.map((d) => [
    d.id,
    {
      id: d.id, def: d, loop: d.playback === "loop",
      durations: d.durations ?? Array(d.frames).fill(1000 / (d.fps ?? 8)),
      events: Array.from({ length: d.frames }, (_, i) => (d.events ?? []).filter((e) => e.frame === i).map((e) => e.name)),
      frames: Array(d.frames).fill(null), gaitFrames: GAIT,
      ch: { centerX: 90, baselineY: 160, frameWidth: 181, frameHeight: 181 },
    } as unknown as Clip,
  ]),
);

// Every clip any player starts, from anywhere.
const played = new Set<string>();
let gaitEnd = -1; // frame a walk/run was on when it handed over to idle
const proto = Player.prototype as unknown as { start(this: Player<Clip>, c: Clip): void };
const start = proto.start;
proto.start = function (c) {
  played.add(c.id);
  if (c.id === "idle" && (this.clip.id === "walk" || this.clip.id === "run")) gaitEnd = this.frame;
  start.call(this, c);
};

// ---------- 1. core poses reach each other through core poses only; switched-off art is refused ----------
for (const id of CORE_ANIMS) assert.ok(lib.has(id), `core animation ${id} missing from animations.json`);
for (const a of CORE_ANIMS)
  for (const b of CORE_ANIMS) {
    const p = new Player(lib, a);
    played.clear();
    assert.ok(p.goTo(b), `${a} -> ${b} unreachable in core`);
    for (let t = 0; t < 30_000 && !p.at(b); t += 50) p.update(50);
    assert.ok(p.at(b), `${a} -> ${b} never arrives`);
    const off = [...played].filter((id) => !animOn(id));
    assert.deepEqual(off, [], `${a} -> ${b} routes through ${off}`);
  }
const warn = console.warn;
console.warn = () => {};
for (const d of defs) if (!animOn(d.id)) assert.equal(new Player(lib, "idle").goTo(d.id), false, `${d.id} is off but reachable`);
console.warn = warn;

// ---------- 2. walks end on one of the 2 gait frames closest to idle ----------
const floor: Platform = { id: "floor", y: 1000, x0: 0, x1: 4000, monitorId: "m" };
const ends = new Set<number>();
for (let k = 0; k < 200; k++) {
  const cat = new Cat(lib);
  [cat.platform, cat.x, cat.y, cat.unit] = [floor, 2000, floor.y, 0.5];
  cat.walkTo(2000 + (k % 2 ? 1 : -1) * (5 + k * 7), k % 3 ? "walk" : "run");
  gaitEnd = -1;
  for (let i = 0; i < 20_000 && cat.moving; i++) cat.update(16);
  assert.ok(!cat.moving && cat.pose === "idle", `walk ${k} finished in ${cat.pose} moving=${cat.moving} x=${cat.x}`);
  assert.ok(GAIT.includes(gaitEnd), `walk ${k} ended on frame ${gaitEnd}`);
  ends.add(gaitEnd);
}
assert.equal(ends.size, 2, "both gait frames are used as stop frames");

// ---------- 3. 2000 brain ticks with user interrupts: no gaps, every reaction runs ----------
world.monitors = [{ id: "m", primary: true, frame: { x: 0, y: 0, w: 4000, h: 1000 }, workArea: { x: 0, y: 25, w: 4000, h: 975 }, scaleFactor: 2, groundY: 1000, dock: null }];
const cat = new Cat(lib);
[cat.platform, cat.x, cat.y, cat.unit] = [floor, 2000, floor.y, 0.5];
const rnd = Math.random;
let ticks = 0;
const ctx: Ctx = { now: 0, needs: { energy: 80, hunger: 30, affection: 60, playfulness: 60 }, traits: { lazy: 0.5, curious: 0.5, clingy: 0.5, chaotic: 0.5 }, day: 0, cursor: null, platform: floor, toys: [], activity: "rest" };
const brain = new Brain(cat, ctx, (c) => {
  ticks++;
  c.needs = { energy: rnd() * 100, hunger: rnd() * 100, affection: rnd() * 100, playfulness: rnd() * 100 };
  c.traits = { lazy: rnd(), curious: rnd(), clingy: rnd(), chaotic: rnd() };
  c.day = rnd() * 2 - 1;
  const cur = world.cursor;
  c.cursor = cur ? { x: cur.x, y: cur.y, dist: Math.hypot(cur.x - cat.x, cur.y - cat.y), idleMs: T - cur.t } : null;
  c.activity = cat.activity();
  typing.steady = rnd() < 0.15; // add-on behaviors score as if typing reactions were on
  typing.seen = true;
  typing.idleSec = rnd() < 0.05 ? 400 : 0;
}, () => cat.preempt());

const ran = new Map<string, number>();
let petUntil = 0;
let dropAt = Infinity;
let laserOff = Infinity;
m3.petting = () => T < petUntil;
const pokes: [Behavior, () => void][] = [
  [M3.click, () => {}], [M3.spam, () => {}], [M3.bat, () => {}], [M3.chase, () => {}], [napNow, () => {}],
  [M3.startle, () => {}], [M3.track, () => {}], [M3.laserTired, () => {}], // add-ons and cursor tracking
  [M3.laser, () => {
    laser.on = true;
    laserOff = T + 20_000;
  }],
  [M3.pet, () => void (petUntil = T + 3000 + rnd() * 5000)],
  [M3.dragged, () => {
    m3.dragging = true;
    cat.hold(true);
    cat.y = floor.y - 200;
    dropAt = T + 1500;
  }],
];
let lastId = "";
let idleSteps = 0;
let steps = 0;
while (ticks < 2000) {
  T += 33;
  if (rnd() < 0.03 || !world.cursor) world.cursor = { x: cat.x + (rnd() - 0.5) * 600, y: floor.y - rnd() * 200, t: T }; // cursor moves now and then
  if (T > dropAt) {
    dropAt = Infinity;
    m3.dragging = false;
    cat.hold(false);
    cat.fall((rnd() - 0.5) * 900, -rnd() * 600); // thrown
  }
  if (T > laserOff) [laserOff, laser.on] = [Infinity, false];
  if (laser.on && (!brain.current || brain.current.priority === PRIORITY.AUTO)) brain.interrupt(M3.laser, PRIORITY.USER); // as interact.ts
  if (rnd() < 0.002 && !m3.dragging) {
    const [b, before] = pokes[Math.floor(rnd() * pokes.length)]!;
    if (brain.interrupt(b, b === M3.dragged ? PRIORITY.DRAG : PRIORITY.USER)) before();
  }
  if (!cat.grounded && !cat.held && cat.pose === "jump" && brain.current?.b !== fallBehavior && rnd() < 0.001) brain.interrupt(fallBehavior, PRIORITY.WORLD);
  brain.update(T);
  cat.update(33);
  const id = brain.current?.b.id;
  if (id && id !== lastId) ran.set(id, (ran.get(id) ?? 0) + 1);
  lastId = id ?? "";
  assert.ok(animOn(cat.pose), `switched-off animation playing: ${cat.pose}`);
  if (!id) idleSteps++;
  steps++;
}
// The manager's pacing: one behavior hands over to the next in the same update (only the very first
// steps, before the first selection, may have none).
assert.ok(idleSteps / steps < 0.001, `no behavior running on ${idleSteps}/${steps} steps`);
for (const id of ["wander", "rest", "nap", "click", "pet", "dragged", "chase", "laser"]) assert.ok(ran.has(id), `${id} never ran`);
for (const id of ["walk", "run", "sit", "sleep", "jump", "sit_swat", "groom", "startle", "scruff_dangle", "purr", "stretch"]) assert.ok(played.has(id), `${id} never played`);

console.log(`core.check ok: ${ticks} ticks, ${(T / 60_000).toFixed(0)} sim min; behaviors ${[...ran].map(([k, v]) => `${k}:${v}`).join(" ")}; played ${[...played].sort().join(",")}`);
