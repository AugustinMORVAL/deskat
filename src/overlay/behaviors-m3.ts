// M3 behaviors (PLAN §6): reactions to the user. Click, spam, petting, drag and the chase follow the
// simpler "manager" pet that felt more alive. Interrupt-only ones (score 0) are started by interact.ts
// through brain.interrupt with a PRIORITY; cursor/typing ones that the selector scores are registered.
// Add-ons (laser, typing) only run when switched on in Settings.addons. Everything goes through goTo
// (transition graph) and the body's motion.
import { play, startLoop, stopLoop } from "../sound";
import { DEFAULT_SETTINGS } from "../settings/defaults";
import type { Settings } from "../types/ipc";
import { register, type Behavior, type CatApi, type Ctx, type Script } from "./brain";
import type { Cat } from "./cat";
import { CORE } from "./core";
import { napNow } from "./behaviors";
import { laser } from "./laser";
import type { Needs } from "./needs";
import { typing } from "./typing";
import { world } from "./world";

/** Filled in by interact.ts. */
export const m3 = {
  settings: (): Settings => DEFAULT_SETTINGS,
  nudge: (_k: keyof Needs, _d: number) => {},
  petting: () => false, // strokes still coming in, or the cursor resting on the cat
  petDone: () => {}, // petting behavior over: short cooldown before it can start again
  pop: (_id: "heart" | "exclaim") => {}, // a one-off effect over the head
  unit: () => 0.5, // the cat's logical px per art px
  dragging: false,
  wiggleUntil: 0, // rear wiggle before a pounce (interact.ts turns it into a small rocking tilt)
};

// Geometry in art px (scaled by cat.unit). Calibration knobs.
const HEAD: [number, number] = [25, 115]; // sitting head, from the feet point (facing right)
const PAWS: [number, number] = [35, 75]; // where a sitting swat reaches
export const TRACK_ART = 520; // cursor within this of the cat: worth tracking
const POUNCE_DX: [number, number] = [20, 300]; // pounce range in front
const POUNCE_DY: [number, number] = [-130, 40]; // cursor height vs feet (pounces stay low arcs)
export const BAT_REACH_ART = 60;
const CHASE_MS = 9000; // a chase gives up after this
const CHASE_REACH_ART = 30; // close enough: the chase ends
const CHASE_RUN_ART = 320; // farther than this: runs, else walks
const LEAP_ABOVE_ART: [number, number] = [90, 700]; // cursor this high above the feet (and near): leaps at it
const LEAP_NEAR_ART = 200;
const POUNCE_MAX_ART = 160; // longest pounce

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const chance = (p: number) => Math.random() < p;
const n01 = (v: number) => v / 100;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const now = () => performance.now();
const body = (c: CatApi) => c as Cat; // behaviors run on the real body (player, jump physics, tilt)
const asleep = (c: Cat) => c.pose === "sleep" || c.pose === "lie_down_to_sleep";
const games = () => m3.settings().features.cursorGames;

/** head_track frame looking toward global (x, y): 0 behind, 1 at me, 2 up, 3 ahead, 4 down, 5 low. */
export function headFrame(cat: { x: number; y: number; mirrored: boolean; unit: number }, x: number, y: number): number {
  const f = cat.mirrored ? -1 : 1;
  const dx = ((x - cat.x) * f) / cat.unit - HEAD[0]; // + = in front
  const dy = (y - cat.y) / cat.unit + HEAD[1]; // + = below the head
  if (dx < -40) return 0;
  if (dx < 25 && dy < 0) return 1;
  const deg = (Math.atan2(dy, Math.max(dx, 1)) * 180) / Math.PI;
  return deg < -35 ? 2 : deg < 15 ? 3 : deg < 50 ? 4 : 5;
}


export function nearPaws(cat: Cat, reachArt: number): boolean {
  const c = world.cursor;
  if (!c) return false;
  const f = cat.mirrored ? -1 : 1;
  return Math.hypot(c.x - (cat.x + f * PAWS[0] * cat.unit), c.y - (cat.y - PAWS[1] * cat.unit)) < reachArt * cat.unit;
}

function inPounceRange(cat: Cat, c: { x: number; y: number }) {
  const dx = Math.abs(c.x - cat.x) / cat.unit;
  const dy = (c.y - cat.y) / cat.unit;
  return dx >= POUNCE_DX[0] && dx <= POUNCE_DX[1] && dy >= POUNCE_DY[0] && dy <= POUNCE_DY[1];
}

/** Pounce (jump physics: take_off/land events) toward x, at most `maxArt` away, landing on this platform. */
function pounceAt(b: Cat, x: number, maxArt: number) {
  const [lo, hi] = b.range;
  return b.jumpTo(clamp(clamp(x, b.x - maxArt * b.unit, b.x + maxArt * b.unit), lo, hi), b.y, { pose: CORE ? "jump" : "pounce" });
}

/** Crouches before a pounce: the stalk row, or in core mode a held jump frame 0 (from idle). */
export function* crouch(b: Cat): Script {
  if (!CORE) return yield b.goTo("stalk");
  yield b.goTo("idle");
  yield b.crouch();
}

/** Settles in `rest` (a loop pose, so face() can run), then turns toward x if needed. */
function* turnTo(b: Cat, x: number, rest = "sit"): Script {
  yield b.goTo(rest);
  if (Math.abs(x - b.x) > 10 * b.unit && x < b.x !== b.mirrored) yield b.face(x < b.x);
}

/**
 * Sits and follows the cursor with the head: the head_track frame is picked from the cursor's
 * direction (manual frames), not from time. `fixed` holds one frame (1 = looks at me).
 */
function* track(b: Cat, ms: number, stop: () => boolean = () => false, fixed?: number): Script {
  yield b.goTo("sit");
  if (b.pose !== "sit") return;
  if (CORE) {
    // head_track is deferred: sits looking straight ahead, turns round if the cursor stays behind.
    let behind = 0;
    for (const end = now() + ms; now() < end && !stop(); yield { ms: 100 }) {
      const c = world.cursor;
      if (!c || Math.abs(c.x - b.x) < 40 * b.unit || c.x < b.x === b.mirrored) behind = 0;
      else if (!behind) behind = now();
      else if (now() - behind > 1200) {
        yield b.face(!b.mirrored);
        behind = 0;
      }
    }
    return;
  }
  const p = b.player;
  const enter = () => {
    p.goTo("head_track");
    p.manual = true;
  };
  enter();
  const end = now() + ms;
  let behind = 0;
  try {
    while (now() < end && !stop()) {
      const c = world.cursor;
      const f = fixed ?? (c ? headFrame(b, c.x, c.y) : 3);
      p.setFrame(f);
      if (fixed === undefined && f === 0) {
        behind ||= now();
        if (now() - behind > 1200) {
          // been looking over the shoulder a while: turn around (via sit, a settled pose)
          p.preempt();
          yield b.goTo("sit");
          yield b.face(!b.mirrored);
          enter();
          behind = 0;
        }
      } else behind = 0;
      yield { ms: 100 };
    }
  } finally {
    if (p.clip.id === "head_track") p.preempt(); // leaves the held frame right away on the next goTo
  }
}

/** Creeps closer if needed, crouches with a rear wiggle, pounces at the cursor (jump physics). */
function* stalkPounce(b: Cat): Script {
  let c = world.cursor;
  if (!c) return;
  yield* turnTo(b, c.x, "idle");
  const gap = Math.abs(c.x - b.x) / b.unit;
  if (gap > POUNCE_MAX_ART) yield b.walkTo(c.x + Math.sign(b.x - c.x) * (POUNCE_MAX_ART - 30) * b.unit, gap > 300 ? "run" : "walk");
  yield* crouch(b);
  const from = { ...c };
  const ms = rand(900, 1800);
  m3.wiggleUntil = now() + ms;
  yield { ms, until: () => !world.cursor || Math.hypot(world.cursor.x - from.x, world.cursor.y - from.y) > 80 * b.unit };
  m3.wiggleUntil = 0;
  c = world.cursor;
  if (!c || !inPounceRange(b, c) || c.x < b.x !== b.mirrored) {
    yield b.goTo("idle"); // it got away
    return;
  }
  yield pounceAt(b, c.x, POUNCE_MAX_ART);
  m3.nudge("playfulness", -8);
  if (world.cursor && Math.abs(world.cursor.x - b.x) < 30 * b.unit && chance(0.5)) play("chirp"); // got it
  yield b.goTo("idle");
  yield b.wait(rand(800, 1600));
}

/** A few swats at whatever is in front, then sits. */
function* swats(b: Cat, n: number): Script {
  for (let i = 0; i < n; i++) yield b.goTo("sit_swat");
  yield b.goTo("sit");
}

/** Crouch (held jump frame 0) with a rear wiggle, then a short pounce toward x on this platform. */
function* pounce(b: Cat, x: number): Script {
  yield b.goTo("idle");
  if (x < b.x !== b.mirrored) yield b.face(x < b.x);
  yield b.crouch();
  const ms = rand(400, 900);
  m3.wiggleUntil = now() + ms;
  yield { ms };
  m3.wiggleUntil = 0;
  const [lo, hi] = b.range;
  yield b.jumpTo(clamp(clamp(x, b.x - POUNCE_MAX_ART * b.unit, b.x + POUNCE_MAX_ART * b.unit), lo, hi), b.y);
  yield { until: () => b.grounded && b.pose !== "jump", ms: 3000 };
}

let lastClick = "";

export const M3 = {
  /** Single click: a heart, then a hop, a swat or a chirp (never the same twice). Asleep: startled awake, stretches. */
  click: {
    id: "click",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      if (asleep(b)) {
        m3.nudge("energy", 10);
        yield b.goTo("startle"); // "!" is in the startle row's effects
        yield b.goTo("stretch");
        yield b.goTo("idle");
        return;
      }
      m3.pop("heart");
      const c = world.cursor;
      const kinds = ["hop", "swat", "chirp"].filter((k) => k !== lastClick);
      const kind = kinds[Math.floor(Math.random() * kinds.length)]!;
      lastClick = kind;
      if (kind === "hop") {
        yield b.goTo("idle");
        yield b.hop((b.mirrored ? -1 : 1) * rand(0, 40) * b.unit);
        yield b.goTo("idle");
      } else if (kind === "swat") {
        if (c) yield* turnTo(b, c.x);
        yield* swats(b, 1);
        yield b.wait(rand(500, 1200));
      } else {
        play("chirp");
        if (c) yield* turnTo(b, c.x);
        yield b.wait(rand(1200, 2500));
      }
    },
  } satisfies Behavior,

  /** 4+ clicks in 2 s: "!", runs off, composes itself with a groom. Affection drops a little. */
  spam: {
    id: "annoyed",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      m3.nudge("affection", -6);
      if (chance(0.3)) play("hiss");
      yield b.goTo("startle");
      const c = world.cursor;
      const away = c ? Math.sign(b.x - c.x) || 1 : b.mirrored ? 1 : -1;
      yield b.walkTo(b.x + away * rand(250, 450) * b.unit, "run");
      yield b.goTo("groom"); // back turned
      yield b.wait(rand(2000, 4000));
      yield b.goTo("sit");
    },
  } satisfies Behavior,

  /** Stroked, or the cursor rests on it: purrs (hearts in the purr row) while it lasts. */
  pet: {
    id: "pet",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      startLoop("purr");
      try {
        yield b.goTo("purr");
        while (m3.petting()) {
          m3.nudge("affection", 0.5); // ~ +1.2/s while petted
          yield { until: () => !m3.petting(), ms: 400 };
        }
        yield b.goTo("sit");
        yield b.wait(rand(1000, 2500));
      } finally {
        stopLoop("purr");
        m3.petDone();
      }
    },
  } satisfies Behavior,

  /** Picked up by the scruff: dangles (interact.ts moves and swings it), then flies or falls and lands on its feet. */
  dragged: {
    id: "dragged",
    score: () => 0,
    *run(cat, c) {
      const b = body(cat);
      yield b.goTo("scruff_dangle");
      yield { until: () => !m3.dragging };
      yield { until: () => b.grounded && b.pose !== "jump" };
      yield b.wait(rand(300, 700));
      const r = Math.random();
      if (r < 0.2 + 0.3 * c.traits.chaotic - 0.2 * n01(c.needs.affection)) yield b.goTo("startle");
      else if (r < 0.7) {
        yield b.goTo("groom"); // restores its dignity
        yield b.wait(rand(1500, 3500));
        yield b.goTo("sit");
      } else yield b.wait(rand(500, 1500));
    },
  } satisfies Behavior,

  /** The cursor passed close to the paws: a few swats while it stays near. */
  bat: {
    id: "bat_cursor",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      const c = world.cursor;
      if (!c) return;
      yield* turnTo(b, c.x);
      for (let i = 0; i < 3 && (i === 0 || nearPaws(b, BAT_REACH_ART * 1.5)); i++) yield b.goTo("sit_swat");
      yield b.goTo("sit");
      yield b.wait(rand(800, 1800));
    },
  } satisfies Behavior,

  /**
   * The cursor was waved around near it: "!", runs (or walks) after it, following it as it moves. At the
   * end: leaps at it if it is above, else pounces or swats at it, then sits.
   */
  chase: {
    id: "chase",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      m3.pop("exclaim");
      const start = world.cursor;
      if (!start) return;
      const gait = Math.abs(start.x - b.x) > CHASE_RUN_ART * b.unit ? "run" : "walk";
      for (const end = now() + CHASE_MS; now() < end; ) {
        const c = world.cursor;
        if (!c || Math.abs(c.x - b.x) < CHASE_REACH_ART * b.unit) break;
        if (!b.retarget(c.x)) b.walkTo(c.x, gait); // starts, or turns round to follow
        if (!b.moving) break; // as close as this platform allows
        yield { ms: 120 };
      }
      m3.nudge("playfulness", -6);
      m3.nudge("energy", -4);
      const c = world.cursor;
      if (!c || !b.grounded) return;
      const above = (b.y - c.y) / b.unit;
      if (above > LEAP_ABOVE_ART[0] && above < LEAP_ABOVE_ART[1] && Math.abs(c.x - b.x) < LEAP_NEAR_ART * b.unit) {
        yield b.goTo("idle");
        const [lo, hi] = b.bounds();
        yield b.jumpTo(clamp(c.x, lo, hi), c.y + 40 * b.unit); // paws up at the cursor; gravity brings it down
        yield { until: () => b.grounded && b.pose !== "jump", ms: 5000 };
        yield b.goTo("idle");
      } else if (chance(0.4) && Math.abs(c.x - b.x) > 40 * b.unit) {
        yield* pounce(b, c.x);
        if (world.cursor && Math.abs(world.cursor.x - b.x) < 30 * b.unit && chance(0.5)) play("chirp"); // got it
      } else {
        if (Math.abs(c.x - b.x) > 10 * b.unit) yield* turnTo(b, c.x);
        yield* swats(b, 1 + Math.floor(rand(0, 2)));
      }
      yield b.wait(rand(800, 1800));
    },
  } satisfies Behavior,

  /** A sudden typing burst. */
  startle: {
    id: "startle",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      yield b.goTo("startle");
      const c = world.cursor;
      if (c) yield* turnTo(b, c.x, "idle");
      yield b.wait(rand(800, 1800));
    },
  } satisfies Behavior,

  /** Laser pointer mode: chases the dot nonstop (run, stalk, pounce), watches it when out of reach. */
  laser: {
    id: "laser",
    score: () => 0,
    *run(cat) {
      const b = body(cat);
      let seen = -1;
      while (laser.on) {
        const d = world.cursor;
        if (!d) {
          yield b.goTo("sit");
          yield { ms: 500 };
          continue;
        }
        if (d.t === seen) {
          // the dot holds still: freeze, then sit and stare at it
          yield b.goTo("idle");
          yield { until: () => !laser.on || world.cursor?.t !== seen, ms: 1500 };
          if (laser.on && world.cursor?.t === seen) yield* track(b, 4000, () => !laser.on || world.cursor?.t !== seen);
          continue; // chases again once the dot moves (its t changes)
        }
        seen = d.t;
        const u = b.unit;
        const [lo, hi] = b.range;
        const dx = clamp(d.x, lo, hi) - b.x;
        const dy = (d.y - b.y) / u;
        if (Math.abs(dx) > 110 * u) {
          yield b.walkTo(b.x + dx - Math.sign(dx) * 60 * u, Math.abs(dx) > 250 * u ? "run" : "walk");
        } else if (dy > POUNCE_DY[0] - 30 && dy < 60) {
          if (chance(0.35)) {
            yield* turnTo(b, d.x, "idle");
            yield* crouch(b);
            const ms = rand(300, 700);
            m3.wiggleUntil = now() + ms;
            yield { ms };
          }
          const t = world.cursor ?? d;
          yield pounceAt(b, t.x, 140);
        } else {
          yield* track(b, 1200, () => !laser.on || world.cursor?.t !== seen); // too high: stares up at it
          if (chance(0.3)) yield b.hop((b.mirrored ? -1 : 1) * 10 * u);
        }
      }
      yield b.goTo("sit");
      yield b.wait(rand(1000, 2000));
    },
  } satisfies Behavior,

  /** The laser auto-ended: worn out, flops down, likely naps. */
  laserTired: {
    id: "laser_tired",
    score: () => 0,
    *run(cat, c) {
      m3.nudge("energy", -35);
      m3.nudge("playfulness", -40);
      yield cat.goTo(CORE ? "sit" : "loaf"); // core: loaf is deferred
      yield cat.wait(rand(3000, 6000));
      if (c.needs.energy < 60 || chance(0.6)) yield* napNow.run(cat, c);
    },
  } satisfies Behavior,

  /** Cursor near a sitting cat: head follows it; cursor still 1-3 s in range: stalk and pounce. */
  track: {
    id: "track_cursor",
    loop: true,
    score: (c: Ctx) => {
      if (!games() || !c.cursor || c.activity === "sleep" || c.cursor.idleMs > 5000) return 0;
      return c.cursor.dist < TRACK_ART * m3.unit() ? 0.75 + 0.3 * c.traits.clingy + 0.2 * c.traits.curious + 0.2 * n01(c.needs.playfulness) : 0;
    },
    *run(cat, c) {
      const b = body(cat);
      const need = rand(1000, 3000); // stillness before it decides to hunt
      let rolled = false;
      let hunt = false;
      yield* track(b, rand(6000, 12000), () => {
        const cur = world.cursor;
        if (!cur || now() - cur.t > 6000 || Math.hypot(cur.x - b.x, cur.y - b.y) > TRACK_ART * b.unit * 1.3) return true;
        const still = now() - cur.t;
        if (still < need) rolled = false;
        else if (!rolled) {
          rolled = true;
          hunt = inPounceRange(b, cur) && chance(0.2 + 0.6 * n01(c.needs.playfulness) + 0.2 * c.traits.chaotic);
        }
        return hunt;
      });
      if (hunt) yield* stalkPounce(b);
    },
  } satisfies Behavior,

  /** Steady typing: sits and watches. */
  watchTyping: {
    id: "watch_typing",
    loop: true,
    score: (c: Ctx) =>
      m3.settings().addons.typing && typing.steady && c.activity !== "sleep" ? 0.7 + 0.2 * c.traits.curious + 0.2 * c.traits.clingy : 0,
    *run(cat) {
      const b = body(cat);
      const c = world.cursor;
      if (c) yield* turnTo(b, c.x);
      yield* track(b, rand(6000, 14000), () => !typing.steady);
    },
  } satisfies Behavior,

  /** No input for 5+ min: gets sleepy and naps. */
  idleNap: {
    id: "idle_nap",
    score: (c: Ctx) =>
      m3.settings().addons.typing && typing.seen && typing.idleSec >= 300 && c.activity !== "sleep" ? 1.2 + 0.6 * (1 - n01(c.needs.energy)) : 0,
    run: (cat, c) => napNow.run(cat, c),
  } satisfies Behavior,
};

register(M3.track, M3.watchTyping, M3.idleNap);
