// M4 "World" (PLAN §5): jumps between platforms (Dock, screen bottoms, window tops), hang & climb,
// peeking past screen edges, riding moving windows and startled falls, never lost offscreen,
// multi-monitor summon, and the toys: knick-knacks, yarn ball, cardboard box, food bowl.
// main.ts calls initM4 once and the returned hooks every step.
import { setMuted } from "../sound";
import { GEN } from "../sprites";
import type { SpritesFile } from "../types/assets";
import type { DrawItem, HitRegion, MonitorInfo, Settings, WorldSnapshot } from "../types/ipc";
import { fallBehavior } from "./behaviors";
import { crouch } from "./behaviors-m3";
import { PRIORITY, register, type Behavior, type Brain, type CatApi, type Ctx, type Script, type Wait } from "./brain";
import type { Cat } from "./cat";
import { CORE } from "./core";
import { host } from "./host";
import { NEUTRAL } from "./needs";
import { platformUnder, reachable, type JumpTarget, type Plat } from "./platforms";
import { KNICKS, Toys, type ToyKind, type ToyObj } from "./toys";
import { world } from "./world";

// Art px (times the cat's unit) unless noted. Calibration knobs.
const HANG_DROP = 147; // feet below the ledge while hanging (paws on top: hang row bbox top ~13, baseline 160)
const HANG_IN = 18; // paws this far in from the ledge's end
const CLIMB_PAWS = 120; // feet below the ledge when climbing starts (climb row paws ~40)
const CLIMB_TOP = 75; // ...and when it hops onto the top
const CLIMB_SPEED = 45; // art px/s
const OFF = 200; // how far past a platform end the cat may walk (offscreen)
const HIDE = 95; // feet this far past a screen edge = the whole cell is hidden
const EAT_DX = 62; // bowl offset in the `eat` row (animations.json effects)
const KNOCK_DX = 60; // paw reach of `knock_off`
const SWAT_REACH: [number, number] = [-15, 130]; // a swat_hit moves toys this far in front of the feet
const MIN = 60_000;

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const chance = (p: number) => Math.random() < p;
const pos = (v: number) => Math.max(0, v);
const n01 = (v: number) => v / 100;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

let body: Cat;
let brain: Brain;
let toys: Toys | null = null;
let settings: () => Settings;
let hangWin: number | undefined; // window whose ledge the cat hangs from
let rideWin: number | undefined; // window the cat stood on last step (its loss = startled fall)
let ride: { id: number; x: number; y: number } | null = null;

// ---------- geometry helpers ----------
const fs = (monitorId: string) => world.fullScreen.includes(monitorId); // M5: a full-screen app is showing there
const u = () => body.unit;
const cell = () => body.player.clip.ch;
const curPlat = () => body.platform as Plat | null;
const targets = (): JumpTarget[] =>
  body.grounded && !body.pinned && !body.held ? reachable(world.platforms, curPlat(), body.x, body.y, u(), cell().centerX, cell().frameWidth - cell().centerX).filter((j) => !fs(j.p.monitorId)) : [];
const platOf = (t: ToyObj) => platformUnder(world.platforms, t.x, t.y);
const samePlat = (p: Plat | null) => !!p && curPlat()?.id === p.id;
const live = (kind: ToyKind) => (toys?.list ?? []).filter((t) => t.kind === kind && !t.ghost && !t.fade);
const one = (kind: ToyKind) => live(kind)[0];
const ledgeY = (p: Plat) => (hangWin !== undefined ? world.shown.get(hangWin)?.y : p.y);

function offEdge(on: boolean) {
  body.overhang = on ? OFF : 0;
  world.edgeSlack = on ? OFF * u() : 0;
}

/** Sides where the platform ends at a screen edge with no screen beyond: the cat can walk out there. */
function edgeSides(p: Plat): { dir: number; edge: number }[] {
  const out: { dir: number; edge: number }[] = [];
  if (p.winId !== undefined) return out; // only floors/Docks extend offscreen (world.edgeSlack)
  const l = world.monitorAt(p.x0 + 1, p.y - 1).frame;
  const r = world.monitorAt(p.x1 - 1, p.y - 1).frame;
  if (Math.abs(p.x0 - l.x) < 2 && !world.onScreen(p.x0 - 3, p.y - 3)) out.push({ dir: -1, edge: p.x0 });
  if (Math.abs(p.x1 - (r.x + r.w)) < 2 && !world.onScreen(p.x1 + 3, p.y - 3)) out.push({ dir: 1, edge: p.x1 });
  return out;
}

function weighted<T>(xs: T[], w: (x: T) => number): T {
  const ws = xs.map(w);
  let r = Math.random() * ws.reduce((a, b) => a + b, 0);
  for (let i = 0; i < xs.length; i++) if ((r -= ws[i]!) <= 0) return xs[i]!;
  return xs.at(-1)!;
}

// ---------- movement scripts ----------
/** Walks to the take-off point and jumps; with `hang`, an upward jump from the side may fall a bit short and catch the ledge. */
function* jumpVia(cat: CatApi, j: JumpTarget, hang = false): Script {
  if (Math.abs(j.sx - body.x) > 3 * u()) yield cat.walkTo(j.sx);
  if (Math.abs(body.x - j.sx) > 12 * u() || !body.grounded) return;
  if (Math.abs(j.tx - body.x) > 4 * u()) yield cat.face(j.tx < body.x);
  const fromLeft = j.sx < j.p.x0;
  if (hang && body.y - j.p.y > 50 * u() && (fromLeft || j.sx > j.p.x1)) {
    yield body.jumpTo(fromLeft ? j.p.x0 + HANG_IN * u() : j.p.x1 - HANG_IN * u(), j.p.y + HANG_DROP * u(), { hang: true });
    if (body.pose === "hang") yield* hangAndClimb(cat, j.p, fromLeft ? 1 : -1);
  } else yield body.jumpTo(j.tx, j.ty);
}

/** Dangles from the ledge (swing transform), scrambles up with `climb`, hops onto the top. `dir` = towards the ledge's middle. */
function* hangAndClimb(cat: CatApi, p: Plat, dir: number): Script {
  hangWin = p.winId;
  try {
    yield cat.wait(rand(900, 2600));
    if (body.pose !== "hang") return;
    yield cat.goTo("climb");
    let y = ledgeY(p);
    if (y === undefined || (body.pose as string) !== "climb") return;
    body.y = y + CLIMB_PAWS * u(); // paws stay on the edge across hang -> climb
    for (let t = performance.now(); (y = ledgeY(p)) !== undefined && body.y > y + CLIMB_TOP * u(); ) {
      yield cat.wait(16);
      if ((body.pose as string) !== "climb") return;
      const now = performance.now();
      body.y -= (CLIMB_SPEED * u() * Math.min(100, now - t)) / 1000;
      t = now;
    }
    if (y === undefined) return;
    const top = platformUnder(world.platforms, body.x + dir * 40 * u(), y - 1);
    if (!top || Math.abs(top.y - y) > 2) return; // the ledge got covered: let go
    const half = cell().centerX * u();
    yield body.jumpTo(clamp(body.x + dir * 45 * u(), top.x0 + half, top.x1 - half), top.y);
  } finally {
    hangWin = undefined;
    body.pinned = false; // still hanging after an interrupt: ground following drops it
  }
}

/** Gets onto the platform where toy `t` is (jumping if reachable). */
function* reach(cat: CatApi, t: ToyObj): Generator<Wait, boolean, void> {
  for (let i = 0; i < 3; i++) {
    const tp = platOf(t);
    if (!tp || !body.grounded) return false;
    if (samePlat(tp)) return true;
    const js = targets().filter((j) => j.p.id === tp.id);
    if (!js.length) return false;
    yield* jumpVia(cat, js.sort((a, b) => Math.abs(a.tx - t.x) - Math.abs(b.tx - t.x))[0]!);
    yield { until: () => body.grounded && body.pose !== "jump", ms: 3000 };
  }
  return samePlat(platOf(t));
}

function* watch(cat: CatApi, t: ToyObj): Script {
  if (Math.abs(t.x - body.x) > 10 * u()) yield cat.face(t.x < body.x);
  yield cat.goTo("sit");
  yield cat.wait(rand(1500, 3500));
}

function* walkOffscreen(cat: CatApi, dir: number, edge: number): Script {
  offEdge(true);
  yield cat.walkTo(edge + dir * HIDE * u());
}

/** Leaves monitor `m` by its side edge `dir`: down from ledges to a floor/Dock touching that edge, then out. */
function* leave(cat: CatApi, m: MonitorInfo, dir: number): Script {
  const edge = dir > 0 ? m.frame.x + m.frame.w : m.frame.x;
  for (let i = 0; i < 6; i++) {
    yield { until: () => body.grounded && body.pose !== "jump", ms: 5000 };
    const p = curPlat();
    if (!p) return;
    const end = dir > 0 ? p.x1 : p.x0;
    if (Math.abs(end - edge) < 2 && p.winId === undefined) return yield* walkOffscreen(cat, dir, edge);
    body.overhang = OFF; // walk past the end: ground following makes it drop to what is below
    yield cat.walkTo(end + dir * 40 * u(), "run");
    body.overhang = 0;
  }
}

/** Walks in from the side edge of `m` (placed offscreen first: never seen teleporting); drops in from the top if no floor touches that edge. */
function* enter(cat: CatApi, m: MonitorInfo, fromLeft: boolean): Script {
  const f = m.frame;
  const edge = fromLeft ? f.x : f.x + f.w;
  const out = fromLeft ? -1 : 1;
  const p = world.platforms
    .filter((q) => q.winId === undefined && Math.abs((fromLeft ? q.x0 : q.x1) - edge) < 2 && q.y > f.y && q.y <= f.y + f.h)
    .sort((a, b) => b.y - a.y)[0];
  const unit = settings().zoom / m.scaleFactor;
  if (!p) {
    body.place(clamp(body.x, f.x + 120 * unit, f.x + f.w - 120 * unit), f.y - 5);
    body.fall();
    yield { until: () => body.grounded && body.pose !== "jump", ms: 8000 };
    return;
  }
  offEdge(true);
  body.place(edge + out * HIDE * unit, p.y);
  body.platform = p;
  body.mirrored = out > 0; // facing inwards
  yield cat.walkTo(edge - out * rand(100, 260) * unit);
}

// ---------- interrupt-only behaviors ----------
const startleFall: Behavior = {
  id: "fall",
  score: () => 0,
  *run(cat) {
    try {
      yield cat.wait(rand(300, 450)); // the scramble: startled, in the air for a beat
    } finally {
      if (body.pinned) body.fall();
    }
    yield { until: () => body.grounded && body.pose !== "jump" };
    yield cat.wait(rand(500, 1200));
  },
};

const backIn: Behavior = {
  id: "back_in",
  score: () => 0,
  *run(cat) {
    const m = world.monitorAt(body.x, body.y - 1);
    try {
      yield* enter(cat, m, body.x < m.frame.x + m.frame.w / 2);
    } finally {
      offEdge(false);
    }
  },
};

const summon: Behavior = {
  id: "summon",
  score: () => 0,
  *run(cat) {
    const cur = world.cursor;
    let m = cur ? world.monitorAt(cur.x, cur.y) : world.primary();
    if (!settings().addons.multiMonitor) m = world.primary();
    const here = world.monitorAt(body.x, body.y - 1);
    if (fs(m.id)) m = here; // never onto a full-screen app: comes over on its own screen instead
    const p = curPlat();
    const spans = !!p && p.x0 < m.frame.x + m.frame.w && p.x1 > m.frame.x; // already on a surface reaching that screen
    try {
      if (here.id !== m.id && !spans) {
        const right = m.frame.x + m.frame.w / 2 > here.frame.x + here.frame.w / 2;
        yield* leave(cat, here, right ? 1 : -1);
        yield* enter(cat, m, right);
      }
    } finally {
      offEdge(false);
    }
    if (cur && body.grounded) {
      const [lo, hi] = body.range;
      const x = clamp(cur.x, lo, hi);
      if (Math.abs(x - body.x) > 30 * u()) yield cat.walkTo(x, Math.abs(x - body.x) > 300 * u() ? "run" : "walk");
      yield cat.face(cur.x < body.x);
    }
    yield cat.goTo("sit");
    yield cat.wait(rand(2500, 5000));
  },
};

// ---------- autonomous behaviors ----------
const explore: Behavior = {
  id: "explore",
  score: (c) => (!toys || !targets().length ? 0 : 0.1 + 0.45 * c.traits.curious + 0.1 * pos(c.day) + 0.15 * n01(c.needs.energy) - 0.2 * c.traits.lazy),
  *run(cat, c) {
    const ts = targets();
    if (!ts.length) return;
    // curious cats like windows and high places; toys attract
    const j = weighted(ts, (j) => 1 + (j.p.winId !== undefined ? c.traits.curious : 0) + (pos(body.y - j.p.y) / (150 * u())) * c.traits.curious + ((toys?.list ?? []).some((t) => platOf(t)?.id === j.p.id) ? 1.5 : 0));
    yield* jumpVia(cat, j, !CORE && chance(0.25 + 0.25 * c.traits.curious)); // core: hang/climb deferred
    yield { until: () => body.grounded && body.pose !== "jump", ms: 3000 };
    if (chance(0.5)) {
      yield cat.goTo("sit"); // admire the view
      yield cat.wait(rand(1500, 4000));
    }
  },
};

const peek: Behavior = {
  id: "peek",
  score: (c) => {
    const p = curPlat();
    return !toys || !p || !body.grounded || !edgeSides(p).length ? 0 : 0.05 + 0.3 * c.traits.curious + 0.1 * c.traits.chaotic + 0.05 * pos(c.day);
  },
  *run(cat) {
    const p = curPlat();
    const s = p && edgeSides(p).sort((a, b) => Math.abs(a.edge - body.x) - Math.abs(b.edge - body.x))[0];
    if (!s) return;
    try {
      yield* walkOffscreen(cat, s.dir, s.edge);
      yield cat.wait(rand(1500, 5000));
      body.x = s.edge - s.dir * rand(45, 90) * u(); // pops up over the ledge near where it left
      yield cat.goTo("peek");
      if (chance(0.4)) {
        yield cat.wait(rand(300, 1200));
        yield cat.goTo("peek");
      }
      body.x = s.edge + s.dir * HIDE * u();
      yield cat.wait(rand(600, 2000));
      yield cat.walkTo(s.edge - s.dir * rand(80, 220) * u());
    } finally {
      offEdge(false);
    }
  },
};

const knockOff: Behavior = {
  id: "knock_off",
  score: (c) => {
    const ks = KNICKS.flatMap(live).filter((k) => k.rest && !k.knocked);
    if (!ks.length || !body.grounded) return 0;
    const here = ks.some((k) => samePlat(platOf(k)));
    const there = !here && targets().some((j) => ks.some((k) => platOf(k)?.id === j.p.id));
    return here ? 0.3 + 0.7 * c.traits.chaotic + 0.2 * n01(c.needs.playfulness) : there ? 0.1 + 0.5 * c.traits.chaotic : 0;
  },
  *run(cat) {
    const ks = KNICKS.flatMap(live).filter((k) => k.rest && !k.knocked);
    const k = ks.find((k) => samePlat(platOf(k))) ?? ks.find((k) => targets().some((j) => platOf(k)?.id === j.p.id));
    if (!k || !(yield* reach(cat, k))) return;
    const p = curPlat()!;
    let dir = k.x - p.x0 < p.x1 - k.x ? -1 : 1; // push it towards the nearer end
    const [lo, hi] = body.range;
    let stand = k.x - dir * KNOCK_DX * u();
    if (stand < lo - 1 || stand > hi + 1) [dir, stand] = [-dir, k.x + dir * KNOCK_DX * u()];
    if (stand < lo - 1 || stand > hi + 1) return;
    yield cat.walkTo(stand);
    if (Math.abs(body.x - stand) > 6 * u() || k.knocked) return;
    yield cat.face(dir < 0);
    yield cat.goTo("sit");
    yield cat.wait(rand(1000, 3500)); // the stare
    yield cat.goTo(CORE ? "sit_swat" : "knock_off"); // swat_hit pushes it (listener below); core: knock_off is deferred
    yield cat.goTo("sit");
    yield cat.wait(rand(2000, 3500)); // watches it go
  },
};

const chaseYarn: Behavior = {
  id: "chase_yarn",
  score: (c) => {
    const y = one("yarn");
    if (!y || y.held) return 0;
    if (n01(c.needs.energy) < 0.15) return 0.05;
    return 0.35 + 0.9 * n01(c.needs.playfulness) + 0.25 * c.traits.chaotic + (y.rest && !y.vx ? 0 : 0.6);
  },
  *run(cat, c) {
    const rounds = 3 + Math.floor(rand(0, 3 + 4 * c.traits.chaotic));
    for (let i = 0; i < rounds; i++) {
      const y = one("yarn");
      if (!y || !body.grounded) return;
      if (y.held || !y.rest) {
        if (Math.abs(y.x - body.x) > 10 * u()) yield cat.face(y.x < body.x);
        yield cat.wait(350); // follows it with the eyes until it lands
        continue;
      }
      if (!samePlat(platOf(y))) {
        if (!(yield* reach(cat, y))) return yield* watch(cat, y);
        continue;
      }
      const dir = y.x < body.x ? -1 : 1;
      const d = Math.abs(y.x - body.x);
      const [lo, hi] = body.range;
      if (d > 100 * u()) {
        if (d < 240 * u() && chance(0.45)) {
          yield cat.face(dir < 0);
          yield* crouch(body);
          yield cat.wait(rand(400, 1400));
          yield body.jumpTo(clamp(y.x - dir * 30 * u(), lo, hi), body.y, { pose: CORE ? "jump" : "pounce" });
          yield { until: () => body.grounded, ms: 3000 };
          if (Math.abs(y.x - body.x) < 90 * u()) toys!.hit(y, dir, rand(60, 160), rand(40, 140)); // caught it, it squirts away
        } else yield cat.walkTo(clamp(y.x - dir * 55 * u(), lo, hi), d > 250 * u() ? "run" : "walk");
        continue;
      }
      yield cat.face(dir < 0);
      yield cat.goTo("sit");
      yield cat.goTo("sit_swat"); // swat_hit bats it
      yield cat.wait(rand(200, 800));
    }
    yield cat.goTo("sit");
    yield cat.wait(rand(1500, 3000));
  },
};

const sitInBox: Behavior = {
  id: "box",
  score: (c) => {
    const b = one("box");
    return !b || b.busy || !b.rest || !body.grounded ? 0 : 0.9 + 0.4 * c.traits.curious + 0.3 * c.traits.lazy;
  },
  *run(cat, c) {
    const b = one("box");
    if (!b || !(yield* reach(cat, b))) return;
    yield cat.walkTo(b.x); // behind the box's front layer: already looks like it's in
    if (Math.abs(body.x - b.x) > 3 * u() || !b.rest) return;
    b.busy = true;
    try {
      body.x = b.x;
      yield cat.goTo(CORE ? "sit" : "sit_in_box"); // core: sits behind the box's front layer
      yield cat.wait(rand(8000, 25000)); // peeks out, looks around (the row)
      if (n01(c.needs.energy) < 0.7 && chance(0.4 + 0.4 * c.traits.lazy)) {
        yield cat.goTo("sleep"); // a nap in the box: the front layer hides most of the curled cat
        yield { until: () => c.needs.energy >= 98, ms: rand(1, 4) * MIN };
      }
      yield cat.goTo("idle");
    } finally {
      b.busy = false;
    }
    yield cat.hop((chance(0.5) ? 1 : -1) * rand(50, 80) * u());
  },
};

const eat: Behavior = {
  id: "eat",
  score: (c) => {
    const b = one("bowl");
    return !b || b.empty || !body.grounded ? 0 : 0.4 + 1.6 * n01(c.needs.hunger);
  },
  *run(cat, c) {
    const b = one("bowl");
    if (!b || b.empty) return;
    yield { until: () => b.rest, ms: 2000 };
    if (!(yield* reach(cat, b))) return yield* watch(cat, b);
    const [lo, hi] = body.range;
    const L = b.x - EAT_DX * u();
    const R = b.x + EAT_DX * u();
    const ok = (x: number) => x >= lo - 1 && x <= hi + 1;
    const stand = ok(L) && (!ok(R) || Math.abs(L - body.x) <= Math.abs(R - body.x)) ? L : ok(R) ? R : null;
    if (stand === null) return;
    yield cat.walkTo(stand, Math.abs(stand - body.x) > 200 * u() ? "run" : "walk");
    if (Math.abs(body.x - stand) > 4 * u() || b.empty || b.fade) return;
    yield cat.face(stand > b.x);
    b.busy = true;
    const pose = CORE ? "sit" : "eat"; // core: `eat` is deferred, sits by the bowl (still visible) while hunger drops
    try {
      yield cat.goTo(pose);
      for (const end = performance.now() + rand(6000, 10000); performance.now() < end && body.pose === pose; ) {
        yield cat.wait(500);
        if (c.needs !== NEUTRAL) c.needs.hunger = Math.max(0, c.needs.hunger - 4);
      }
      b.empty = true;
      b.expires = performance.now() + 4000;
    } finally {
      b.busy = false;
    }
    yield cat.goTo("sit");
    if (chance(0.6)) {
      yield cat.goTo("groom"); // licks its chops
      yield cat.wait(rand(2500, 5000));
    }
  },
};

// ---------- M5: never interrupt my work (PLAN §7) ----------
let hidden = false; // napping out of sight: main draws no cat and sends no cat hit region

/** Nearest monitor the cat may live on that shows no full-screen app. */
const freeMonitor = () =>
  (settings().addons.multiMonitor ? world.monitors : [world.primary()])
    .filter((m) => !fs(m.id))
    .sort((a, b) => Math.abs(a.frame.x + a.frame.w / 2 - body.x) - Math.abs(b.frame.x + b.frame.w / 2 - body.x))[0];

/** A full-screen app on the cat's screen: walks to a free screen, else out of sight to nap until it ends, then walks back in. */
const hideFromFullScreen: Behavior = {
  id: "hide_fullscreen",
  score: () => 0,
  *run(cat) {
    try {
      yield { until: () => body.grounded && body.pose !== "jump", ms: 5000 };
      const here = world.monitorAt(body.x, body.y - 1);
      let to = freeMonitor();
      const f = here.frame;
      let dir = to ? (to.frame.x + to.frame.w / 2 > f.x + f.w / 2 ? 1 : -1) : body.x < f.x + f.w / 2 ? -1 : 1;
      const open = (d: number) => !world.onScreen(d > 0 ? f.x + f.w + 3 : f.x - 3, f.y + f.h - 3); // no screen beyond that edge
      if (!to && !open(dir) && open(-dir)) dir = -dir;
      yield* leave(cat, here, dir);
      if (!to) {
        hidden = true; // even if no edge led out of sight
        yield cat.goTo("sleep");
        yield { until: () => !fs(here.id) || !!freeMonitor() };
        to = freeMonitor();
        hidden = false;
        if (!to) return;
      }
      yield* enter(cat, to, to.frame.x + to.frame.w / 2 > body.x);
    } finally {
      hidden = false;
      offEdge(false);
    }
  },
};

/** Camera or mic in use: stays put and sleeps until the meeting is over. */
const meetingNap: Behavior = {
  id: "meeting_nap",
  score: () => 0,
  *run(cat) {
    while (world.meeting) {
      yield { until: () => body.grounded && !body.pinned && body.pose !== "jump", ms: 5000 };
      yield cat.goTo("sleep");
      yield { until: () => !world.meeting, ms: body.pose === "sleep" ? 60_000 : 2000 }; // not asleep yet (fell, ...): try again
    }
    yield cat.wait(rand(800, 2500));
    yield cat.goTo("stretch");
    yield cat.goTo("idle");
  },
};

export const M4_BEHAVIORS = [explore, peek, knockOff, chaseYarn, sitInBox, eat];
register(...M4_BEHAVIORS);

// ---------- wiring ----------
export async function initM4(o: { cat: Cat; brain: Brain; ctx: Ctx; settings: () => Settings; wake: () => void; sprites: SpritesFile; canvas: HTMLCanvasElement; origin: () => { x: number; y: number } }) {
  [body, brain, settings] = [o.cat, o.brain, o.settings];
  const layer = () => {
    const d = document.createElement("div");
    d.style.cssText = "position:fixed;inset:0;pointer-events:none";
    return d;
  };
  const back = layer();
  const front = layer();
  o.canvas.before(back); // toys behind the cat, the box's front layer over it
  o.canvas.after(front);
  const t = new Toys(() => settings().zoom, o.origin, { back, front }, (on) => host.setCapture("toy", on), o.wake);
  await t.load(o.sprites, GEN);
  toys = t;
  t.hidden = (x) => x.busy && ((x.kind === "box" && body.pose === "sit_in_box") || (x.kind === "bowl" && body.pose === "eat"));

  host.on<WorldSnapshot>("world", (s) => {
    world.setSnapshot(s, performance.now());
    o.wake();
  });

  // swat_hit (sit_swat, bat_cursor, knock_off): bats the yarn, pushes a knick-knack off its ledge
  body.listeners.push((ev) => {
    if (ev !== "swat_hit") return;
    const dir = body.mirrored ? -1 : 1;
    const k = t.list
      .filter((x) => !x.ghost && !x.held && x.kind !== "box" && x.kind !== "bowl" && Math.abs(x.y - body.y) < 50 * u())
      .filter((x) => (x.x - body.x) * dir > SWAT_REACH[0] * u() && (x.x - body.x) * dir < SWAT_REACH[1] * u())
      .sort((a, b) => Math.abs(a.x - body.x) - Math.abs(b.x - body.x))[0];
    if (k?.kind === "yarn") t.hit(k, dir, rand(200, 380), rand(120, 280));
    else if (k) t.hit(k, dir, rand(160, 240), rand(40, 90), true);
  });

  // the floor went away: a startled scramble first if it was a window that vanished/moved/got covered
  body.onUngrounded = () => {
    if (rideWin !== undefined) {
      rideWin = undefined;
      if (brain.interrupt(startleFall, PRIORITY.WORLD)) {
        body.pinned = true;
        body.player.force("startle");
        return;
      }
    }
    brain.interrupt(fallBehavior, PRIORITY.WORLD);
    body.fall();
  };

  const spawnOn = (kind: ToyKind, p: Plat, x: number, drop: number, life: number) => t.spawn(kind, x, p.y - drop * t.unitAt(x, p.y), 0, 0, life);
  const catMon = () => world.monitorAt(body.x, body.y - 1);
  const floorOf = (m: MonitorInfo) => world.platforms.filter((p) => p.winId === undefined && p.x0 < m.frame.x + m.frame.w && p.x1 > m.frame.x).sort((a, b) => b.x1 - b.x0 - (a.x1 - a.x0))[0];

  /** A surface near the cat with room for something `w` art px wide (its own platform, else its screen's floor/Dock). */
  const roomy = (w: number) => {
    const need = (w + 2 * cell().frameWidth) * u();
    const p = curPlat();
    return p && body.grounded && p.x1 - p.x0 >= need ? p : floorOf(catMon());
  };

  const spawnKnick = () => {
    const m = catMon();
    const ledges = world.platforms.filter((p) => (p.winId !== undefined || p.id.startsWith("dock")) && p.x1 - p.x0 > 200);
    const near = ledges.filter((p) => p.monitorId === m.id);
    const pool = near.length ? near : ledges;
    if (!pool.length) return;
    const p = pool[Math.floor(Math.random() * pool.length)]!;
    const uu = t.unitAt(p.x0, p.y);
    const x = chance(0.5) ? p.x0 + rand(20, 55) * uu : p.x1 - rand(20, 55) * uu;
    if (t.list.some((q) => Math.abs(q.x - x) < 80 * uu && Math.abs(q.y - p.y) < 5)) return;
    spawnOn(KNICKS[Math.floor(Math.random() * KNICKS.length)]!, p, x, 0, rand(8, 20) * MIN);
  };
  const spawnBox = () => {
    for (const b of live("box")) if (!b.busy) b.expires = 0;
    const p = roomy(154);
    if (!p) return;
    const half = cell().centerX * u();
    const lo = p.x0 + half;
    const hi = p.x1 - half;
    let x = rand(lo, hi);
    for (let i = 0; i < 8 && Math.abs(x - body.x) < 150 * u(); i++) x = rand(lo, hi);
    spawnOn("box", p, x, 150, rand(6, 12) * MIN);
  };
  const spawnBowl = () => {
    for (const b of live("bowl")) t.remove(b);
    const p = roomy(56 + 2 * EAT_DX);
    if (!p) return;
    const half = cell().centerX * u();
    const [lo, hi] = [p.x0 + half + EAT_DX * u(), p.x1 - half - EAT_DX * u()];
    const dir = body.mirrored ? -1 : 1;
    spawnOn("bowl", p, lo > hi ? (p.x0 + p.x1) / 2 : clamp(body.x + dir * 140 * u(), lo, hi), 60, 2 * MIN);
  };
  const throwYarn = () => {
    for (const y of live("yarn")) t.remove(y);
    const c = world.cursor;
    const m = c ? world.monitorAt(c.x, c.y) : catMon();
    const f = m.frame;
    const uu = settings().zoom / m.scaleFactor;
    const x = clamp(c?.x ?? f.x + f.w / 2, f.x + 40, f.x + f.w - 40);
    t.spawn("yarn", x, m.workArea.y + 60 * uu, rand(-220, 220) * uu, rand(0, 150) * uu, 15 * MIN);
  };

  let nextKnick = performance.now() + rand(2, 6) * MIN;
  let nextBox = performance.now() + rand(15, 40) * MIN;
  let nextCheck = 0;

  // M5: full-screen / meeting guard, every step. True while the cat must keep quiet.
  let muted = "";
  let kicked = false; // a quiet behavior just took over: step again right away
  const guardWork = (now: number): boolean => {
    const key = `${world.meeting}${world.fullScreen.length > 0}`;
    if (key !== muted) {
      muted = key;
      setMuted("meeting", world.meeting);
      setMuted("fullscreen", world.fullScreen.length > 0);
    }
    for (const x of t.list) if (!x.busy && !x.held && fs(world.monitorAt(x.x, x.y - 1).id)) x.expires = Math.min(x.expires, now); // nothing drawn over it
    const cur = brain.current?.b;
    if (cur === hideFromFullScreen) return true;
    if (fs(world.monitorAt(body.x, body.y - 1).id) && !body.held) {
      kicked = brain.interrupt(hideFromFullScreen, PRIORITY.QUIET);
      return true;
    }
    if (world.meeting && cur !== meetingNap) kicked = brain.interrupt(meetingNap, PRIORITY.QUIET);
    return world.meeting;
  };

  const lost = () => {
    if (body.held || world.edgeSlack || brain.current?.b === backIn) return false;
    const bottom = Math.max(...world.monitors.map((m) => m.frame.y + m.frame.h));
    if (body.y > bottom + 400) return true; // fell past everything
    if (!body.grounded || body.pinned) return false;
    const c = cell();
    const x0 = body.x - c.centerX * u();
    const y0 = body.y - c.baselineY * u();
    const [w, h] = [c.frameWidth * u(), c.frameHeight * u()];
    return !world.monitors.some((m) => x0 < m.frame.x + m.frame.w && x0 + w > m.frame.x && y0 < m.frame.y + m.frame.h && y0 + h > m.frame.y);
  };

  return {
    /** Before the platform lookup: glide windows, carry the cat (and its hang) along with its window. */
    beforeStep(now: number): boolean {
      world.features = { windowWalking: settings().features.windowWalking, multiMonitor: settings().addons.multiMonitor };
      const gliding = world.update(now);
      if (body.held || body.pose === "scruff_dangle") {
        ride = null;
        rideWin = undefined;
        return gliding;
      }
      if (body.pinned && hangWin !== undefined && !world.shown.has(hangWin)) {
        hangWin = undefined; // the ledge it hung from is gone
        brain.interrupt(fallBehavior, PRIORITY.WORLD);
        body.fall();
      }
      const id = body.pinned ? hangWin : body.grounded ? curPlat()?.winId : undefined;
      const r = id !== undefined ? world.shown.get(id) : undefined;
      if (r && ride && ride.id === id) {
        body.x += r.x - ride.x;
        body.y += r.y - ride.y;
      }
      ride = r && id !== undefined ? { id, x: r.x, y: r.y } : null;
      rideWin = body.grounded && !body.pinned ? curPlat()?.winId : undefined;
      return gliding;
    },
    /** Toys, spawns, the offscreen watchdog; returns ms until the next needed step. */
    step(now: number, dt: number, gliding: boolean): number {
      const f = settings().addons;
      const quiet = guardWork(now);
      if (now > nextKnick) {
        nextKnick = now + rand(3, 9) * MIN;
        if (f.knickKnacks && !quiet && KNICKS.flatMap(live).length < 2) spawnKnick(); // add-on
      }
      if (!f.knickKnacks) for (const k of KNICKS.flatMap(live)) if (!k.knocked) k.expires = Math.min(k.expires, now);
      if (now > nextBox) {
        nextBox = now + rand(20, 45) * MIN;
        if (f.toys && !one("box") && !quiet && chance(0.5)) spawnBox(); // add-on
      }
      if (now > nextCheck) {
        nextCheck = now + 1000;
        if (lost()) brain.interrupt(backIn, PRIORITY.WORLD);
      }
      const next = t.step(now, dt);
      if (kicked) return (kicked = false), 0;
      return Math.min(next, gliding ? 0 : nextCheck - now);
    },
    /** Menu actions handled here (feed, yarn, box, summon; "knick" from the debug panel). */
    menu(a: string): boolean {
      const on = settings().addons;
      if ((["feed", "yarn", "box"].includes(a) && !on.toys) || (a === "knick" && !on.knickKnacks)) return true; // add-on off: a no-op
      if (a === "feed") {
        spawnBowl();
        brain.interrupt(eat, PRIORITY.USER);
      } else if (a === "yarn") throwYarn();
      else if (a === "box") {
        spawnBox();
        brain.interrupt(sitInBox, PRIORITY.USER);
      } else if (a === "summon") brain.interrupt(summon, PRIORITY.USER);
      else if (a === "knick") spawnKnick();
      else return false;
      o.wake();
      return true;
    },
    /** M5: the cat naps out of sight (full-screen app): draw nothing, no cat hit region. */
    hidden: () => hidden,
    hitKey: () => t.hitKey(),
    hitRegions: (): HitRegion[] => t.hitRegions(),
    drawItems: (m: MonitorInfo, layer: "back" | "front"): DrawItem[] => t.drawItems(m, layer),
  };
}
