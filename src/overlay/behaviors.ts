// M2 autonomous behaviors (PLAN §4.1-4.5). Each entry: a score from needs, traits, time of day and
// context, and a tiny state machine (generator) over the cat API. M3/M4 register more entries.
import animationsJson from "../data/animations.json";
import { play } from "../sound";
import type { AnimationsFile } from "../types/assets";
import { register, type Behavior, type CatApi, type Ctx, type Wait } from "./brain";
import { CORE } from "./core";

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const chance = (p: number) => Math.random() < p;
const n01 = (v: number) => v / 100;
const pos = (v: number) => Math.max(0, v);

/** A random feet x on the current platform, at least `minArt` art px away when there is room. */
function spot(cat: CatApi, minArt = 120): number {
  const [lo, hi] = cat.range;
  const min = minArt * cat.unit;
  if (hi - lo < 2 * min) return rand(lo, hi);
  let x: number;
  do x = rand(lo, hi);
  while (Math.abs(x - cat.x) < min);
  return x;
}
const farEnd = (cat: CatApi) => {
  const [lo, hi] = cat.range;
  return cat.x - lo > hi - cat.x ? lo + rand(0, 40) * cat.unit : hi - rand(0, 40) * cat.unit;
};
const sideOf = (cat: CatApi, x: number) => x < cat.x;

/** Standing still never looks frozen: blinks (in the idle row), pauses, look-arounds, sit, loaf. */
function* idleFidget(cat: CatApi, steps: number): Generator<Wait, void, void> {
  for (let i = 0; i < steps; i++) {
    const r = Math.random();
    if (r < 0.35) {
      yield cat.goTo("idle");
      yield cat.wait(rand(1500, 4500));
    } else if (r < 0.6) {
      yield cat.goTo("idle"); // look around: turn, glance, maybe turn back
      yield cat.face(!cat.mirrored);
      yield cat.wait(rand(700, 2200));
      if (chance(0.5)) yield cat.face(!cat.mirrored);
    } else if (r < 0.85) {
      yield cat.goTo("sit");
      yield cat.wait(rand(2500, 7000));
    } else {
      yield cat.goTo(CORE ? "sit" : "loaf"); // core: loaf is deferred
      yield cat.wait(rand(4000, 10000));
    }
  }
}

/** Walks to a spot (if `walk`), sits, sleeps via the transition graph, wakes slowly. */
function* napScript(cat: CatApi, c: Ctx, walk: boolean): Generator<Wait, void, void> {
  if (walk) yield cat.walkTo(spot(cat, 60));
  yield cat.goTo("sit");
  yield cat.wait(rand(800, 2500));
  yield cat.goTo("sleep"); // sit -> lie_down_to_sleep -> sleep
  const minutes = rand(3, 12) * (1 + 0.5 * c.traits.lazy) * (c.day < 0 ? 1.5 : 1);
  yield { until: () => c.needs.energy >= 98, ms: minutes * 60_000 };
  if (!CORE && chance(0.5)) {
    yield cat.goTo("loaf"); // wake slowly (core: loaf is deferred, straight to the stretch)
    yield cat.wait(rand(2000, 6000));
  }
  yield cat.goTo("stretch");
  yield cat.goTo("idle");
  yield cat.wait(rand(1000, 2500));
}

// Animations flagged `variety` in animations.json: new moves the cat performs with no code change.
const VARIETY = (animationsJson as AnimationsFile).animations.filter((a) => a.variety).map((a) => a.id);
const MEOW_EVERY_MS = 120_000;
let meowAt = -Infinity;

export const M2_BEHAVIORS: Behavior[] = [
  {
    id: "wander",
    loop: true,
    score: (c) => 0.4 + 0.3 * c.traits.curious + 0.15 * c.day + 0.2 * n01(c.needs.energy) - 0.25 * c.traits.lazy,
    *run(cat, c) {
      const gait = c.needs.energy > 70 && chance(0.2 + 0.2 * c.traits.chaotic) ? "run" : "walk";
      yield cat.walkTo(spot(cat), gait);
      yield* idleFidget(cat, 1);
    },
  },
  {
    id: "rest",
    loop: true,
    score: (c) => 0.35 + 0.3 * c.traits.lazy + 0.2 * (1 - n01(c.needs.energy)) - 0.1 * c.day,
    *run(cat) {
      yield* idleFidget(cat, 2 + Math.floor(rand(0, 3)));
    },
  },
  {
    id: "groom",
    score: (c) => 0.35 + 0.2 * c.traits.lazy + 0.1 * pos(-c.day),
    *run(cat) {
      yield cat.goTo("groom");
      yield cat.wait(rand(3000, 8000));
      yield cat.goTo("sit");
      yield cat.wait(rand(1000, 3000));
    },
  },
  {
    id: "knead",
    score: (c) => 0.15 + 0.35 * n01(c.needs.affection) + 0.15 * c.traits.clingy,
    *run(cat) {
      yield cat.goTo("knead");
      yield cat.wait(rand(3000, 7000));
      yield cat.goTo("sit");
      yield cat.wait(rand(1000, 2500));
    },
  },
  {
    id: "stretch",
    score: (c) => 0.25 + 0.15 * c.traits.lazy + (c.activity === "rest" ? 0.05 : 0),
    *run(cat) {
      yield cat.goTo("stretch");
      yield cat.goTo("idle");
      yield cat.wait(rand(800, 2000));
    },
  },
  {
    // Sleeps where it is (its current platform: the Dock top in M2), sometimes after strolling to a spot.
    id: "nap",
    score: (c) => {
      const tired = 1 - n01(c.needs.energy);
      if (tired < 0.1) return 0.02;
      return 0.05 + 1.3 * tired * tired + 0.3 * c.traits.lazy + 0.45 * pos(-c.day);
    },
    run: (cat, c) => napScript(cat, c, chance(0.5)),
  },
  {
    // Manager-style zoomies: a burst of running back and forth, turning at the ends, the odd hop.
    id: "zoomies",
    score: (c) => {
      const e = n01(c.needs.energy);
      if (e < 0.6) return 0;
      return 0.02 + 0.5 * e * n01(c.needs.playfulness) + 0.3 * c.traits.chaotic + 0.2 * pos(c.day) - 0.2 * c.traits.lazy;
    },
    *run(cat, c) {
      const laps = 2 + Math.floor(rand(0, 3));
      for (let i = 0; i < laps; i++) {
        yield cat.walkTo(farEnd(cat), "run");
        if (chance(0.3 + 0.3 * c.traits.chaotic)) yield cat.hop((cat.mirrored ? -1 : 1) * rand(10, 40) * cat.unit);
      }
      yield cat.goTo("idle");
      yield cat.wait(rand(1000, 2500));
    },
  },
  {
    id: "tail_chase",
    score: (c) => 0.03 + 0.35 * n01(c.needs.playfulness) + 0.3 * c.traits.chaotic + 0.1 * pos(c.day),
    *run(cat) {
      yield cat.goTo("tail_chase");
      if (chance(0.4)) yield cat.goTo("tail_chase"); // one more spin
      yield cat.goTo("dizzy");
      yield cat.goTo("sit");
      yield cat.wait(rand(1500, 3500));
    },
  },
  {
    id: "hop",
    score: (c) => 0.1 + 0.3 * n01(c.needs.playfulness) + 0.2 * c.traits.chaotic + 0.1 * pos(c.day),
    *run(cat) {
      const dir = cat.mirrored ? -1 : 1;
      const room = dir > 0 ? cat.range[1] - cat.x : cat.x - cat.range[0];
      if (room < 30 * cat.unit) yield cat.face(!cat.mirrored);
      yield cat.hop((cat.mirrored ? -1 : 1) * rand(20, 60) * cat.unit);
      yield cat.wait(rand(800, 2000));
    },
  },
  {
    // Sits and watches the cursor (or the world). M3 replaces the plain sit with head_track.
    id: "sit_and_watch",
    loop: true,
    score: (c) => (c.cursor && c.cursor.dist < 400 ? 0.5 + 0.3 * c.traits.clingy + 0.2 * c.traits.curious : 0.15 + 0.1 * c.traits.curious),
    *run(cat, c) {
      if (c.cursor) yield cat.face(sideOf(cat, c.cursor.x));
      yield cat.goTo("sit");
      for (let i = 0, n = 2 + Math.floor(rand(0, 3)); i < n; i++) {
        yield cat.wait(rand(2000, 5000));
        if (c.cursor && Math.abs(c.cursor.x - cat.x) > 20 * cat.unit && sideOf(cat, c.cursor.x) !== cat.mirrored) yield cat.face(!cat.mirrored);
      }
    },
  },
  {
    // Hungry or lonely: goes to sit near the cursor (M4 feeding replaces hunger's part with the bowl).
    id: "seek_attention",
    score: (c) => {
      if (!c.cursor) return 0;
      const want = pos(n01(c.needs.hunger) - 0.6) * 1.5 + pos(0.4 - n01(c.needs.affection)) * 1.5 + 0.25 * c.traits.clingy;
      return c.cursor.dist > 150 ? want : want * 0.3;
    },
    *run(cat, c) {
      if (!c.cursor) return;
      const [lo, hi] = cat.range;
      const side = c.cursor.x < cat.x ? 1 : -1; // stop just short of it, on our side
      const x = Math.min(hi, Math.max(lo, c.cursor.x + side * 50 * cat.unit));
      if (Math.abs(x - cat.x) > 20 * cat.unit) yield cat.walkTo(x);
      yield cat.face(c.cursor.x < cat.x);
      yield cat.goTo("sit");
      if ((c.needs.hunger > 60 || c.needs.affection < 40) && c.now > meowAt + MEOW_EVERY_MS) {
        meowAt = c.now;
        play("meow"); // silent unless sound is on (and not muted)
      }
      yield cat.wait(rand(4000, 9000));
    },
  },
  {
    // Any animations.json entry flagged `variety` (a new move dropped in as data), now and then.
    id: "variety",
    score: (c) => (VARIETY.length ? 0.12 + 0.15 * c.traits.curious : 0),
    *run(cat) {
      const id = VARIETY[Math.floor(Math.random() * VARIETY.length)]!;
      yield cat.goTo(id);
      if (cat.pose !== id) return; // unreachable from here (see AnimationDef.variety)
      yield cat.wait(rand(2500, 6000)); // loops play a while; one-shots already finished
      yield cat.goTo("sit");
      yield cat.wait(rand(1000, 2500));
    },
  },
];
register(...M2_BEHAVIORS);

/** Menu "Nap now" (or any caller): walk to a spot and sleep, regardless of scores. */
export const napNow: Behavior = { id: "nap", score: () => 0, run: (cat, c) => napScript(cat, c, true) };

/** Shared by interrupts: wait for the cat to be back on its feet (e.g. after a fall). */
export const fallBehavior: Behavior = {
  id: "fall",
  score: () => 0,
  *run(cat) {
    yield { until: () => cat.grounded && cat.pose !== "jump" };
    yield cat.wait(rand(400, 1200));
  },
};

