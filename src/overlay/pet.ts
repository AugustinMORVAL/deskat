// The cat: a TypeScript port of manager-v1's cat.py (the reference for how desKat moves).
// A queue of Steps (frame sequence + optional motion); posture-aware transitions stand <-> sit <-> lie
// are prepended so the next step always starts from the pose the last one ended in. One tick per
// display frame, constant speeds, time-driven frames: no easing, no waiting on a scheduler.
// Units: x/y in global logical points (x = centre of the cat, y = where its feet touch); speeds and
// distances in art px, scaled by `unit` (logical pt per art px).

export type Row = "idle" | "walk" | "run" | "stand_to_sit" | "lie_down_to_sleep" | "jump" | "sit_swat" | "stretch" | "scruff_dangle" | "purr";
export type Posture = "stand" | "sit" | "lie";
export type Particle = "heart" | "exclaim" | "zzz" | "note";

const SIT: Row = "stand_to_sit"; // 0 standing .. 5 sitting
const LIE: Row = "lie_down_to_sleep"; // 0 lying head up .. 5 curled asleep
const PLAY: Row = "sit_swat";

// Calibration knobs, art px (and /s, /s²).
export const WALK = 90; // = STRIDE 6 x 15 fps: paws stay planted
export const RUN = 300;
export const GRAVITY = 2600;

export interface Env {
  bounds(): [number, number]; // range of x
  ground(): number; // floor y
  cursor(): { x: number; y: number } | null;
  emit(p: Particle): void;
  now(): number; // seconds
}

interface Step {
  anim: Row;
  frames: number[];
  fps: number;
  loops: number;
  duration?: number; // seconds; with `until`, the step loops until either
  speed: number;
  until?: () => boolean;
  onStart?: () => void;
  onTick?: (dt: number) => void;
  onEnd?: () => void;
  posture?: Posture;
  interruptible: boolean;
  onWall: "stop" | "turn";
  maxTime: number;
  elapsed: number;
}

const S = (anim: Row, frames: Iterable<number>, fps: number, o: Partial<Step> = {}): Step => ({
  anim, frames: [...frames], fps, loops: 1, speed: 0, interruptible: true, onWall: "stop", maxTime: 20, elapsed: 0, ...o,
});
const R6 = [0, 1, 2, 3, 4, 5];
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const randint = (a: number, b: number) => Math.floor(rand(a, b + 1));
const zeros = (n: number) => Array<number>(n).fill(0);

export class Pet {
  x = 0;
  y = 0;
  vx = 0;
  vy = 0;
  airborne = true; // drops in from the top on launch
  facing = Math.random() < 0.5 ? -1 : 1;
  posture: Posture = "stand";
  plan: Posture = "stand"; // posture once the steps planned so far have run
  energy = rand(70, 100);
  hitWall = false;
  unit = 0.5;
  chase = true;

  queue: Step[];
  step: Step | null = null;
  frameT = 0;
  fi = 0;
  cur: [Row, number] = ["jump", 2];
  override: [Row, number] | null = null;

  held = false;
  heldT = 0;
  grabX = 0;
  grabY = 0;
  dragV = [0, 0];
  clicks: number[] = [];

  last: { x: number; y: number } | null = null;
  cursorSpeed = 0;
  interest = 0;
  chaseCooldown = 3;
  petT = 0;
  petEmit = 0;
  zzzT = 0;

  /** bbox: opaque bounds of a frame in art px, relative to the feet point (centerX, baselineY), facing right. */
  constructor(private env: Env, private bbox: (key: [Row, number]) => [number, number, number, number]) {
    this.queue = this.landSteps();
  }

  k(v: number) {
    return v * this.unit;
  }
  /** What to draw. */
  get frame(): [Row, number] {
    return this.override ?? this.cur;
  }

  // ------------------------------------------------------------ posture
  inferPosture(): Posture {
    const [a, i] = this.cur;
    if (a === LIE) return "lie";
    if (a === SIT) return i >= 3 ? "sit" : "stand";
    if (a === PLAY || a === "purr") return "sit";
    return "stand";
  }
  beginPlan() {
    this.plan = this.posture;
  }
  toStand(): Step[] {
    const p = this.plan;
    this.plan = "stand";
    if (p === "sit") return [S(SIT, [5, 4, 3, 2, 1, 0], 11, { posture: "stand" })];
    if (p === "lie") return [S(LIE, [3, 2, 1, 0], 8), S(SIT, [4, 2, 1, 0], 9, { posture: "stand" })];
    return [];
  }
  toSit(): Step[] {
    const p = this.plan;
    this.plan = "sit";
    if (p === "stand") return [S(SIT, R6, 9, { posture: "sit" })];
    if (p === "lie") return [S(LIE, [3, 2, 1, 0], 7), S(SIT, [4, 5], 8, { posture: "sit" })];
    return [];
  }
  toLie(): Step[] {
    const p = this.plan;
    this.plan = "lie";
    if (p === "stand") return [S(SIT, [0, 3, 4], 8), S(LIE, R6, 4, { posture: "lie" })];
    if (p === "sit") return [S(SIT, [5, 4], 8), S(LIE, R6, 4, { posture: "lie" })];
    return [];
  }

  // ------------------------------------------------------------ behaviours
  idleSteps(): Step[] {
    let seq = zeros(randint(10, 26));
    if (Math.random() < 0.8) seq = [...seq, 0, 3, 3, 0, ...zeros(randint(4, 12))]; // blink
    if (Math.random() < 0.4) seq = [...seq, 4, 4, 4, 4, 4, ...zeros(randint(3, 8))]; // look around
    return [...this.toStand(), S("idle", seq, 7)];
  }

  wanderSteps(fast = false): Step[] {
    const [lo, hi] = this.env.bounds();
    const dist = rand(this.k(250), this.k(1100)) * (fast ? 1.8 : 1);
    let dir = Math.random() < 0.5 ? -1 : 1;
    if (this.x + dir * dist > hi || this.x + dir * dist < lo) dir = -dir;
    const target = Math.min(hi, Math.max(lo, this.x + dir * dist));
    const [anim, fps, speed]: [Row, number, number] = fast ? ["run", 15, RUN] : ["walk", 15, WALK];
    const steps = this.toStand();
    steps.push(S(anim, R6, fps, {
      speed,
      onStart: () => (this.facing = target > this.x ? 1 : -1),
      until: () => Math.abs(this.x - target) < this.k(6) || this.hitWall,
    }));
    if (fast && Math.random() < 0.5) steps.push(...this.jumpSteps(() => this.facing * this.k(260), -this.k(900)));
    return steps;
  }

  zoomiesSteps(): Step[] {
    return [
      ...this.toStand(),
      S("run", R6, 16, { speed: RUN * 1.15, onStart: () => (this.facing = Math.random() < 0.5 ? -1 : 1), duration: rand(2, 4.5), onWall: "turn" }),
      S("idle", zeros(6), 7),
    ];
  }

  sitSteps(): Step[] {
    const steps = [...this.toSit(), S(SIT, [5], 2, { duration: rand(3, 9), posture: "sit" })];
    if (Math.random() < 0.45) steps.push(...this.playSteps(), S(SIT, [5], 2, { duration: rand(1.5, 4), posture: "sit" }));
    return steps;
  }

  playSteps(rounds = randint(1, 3)): Step[] {
    const steps = this.toSit();
    for (let i = 0; i < rounds; i++) {
      steps.push(S(PLAY, [0, 1, 2, 1, 2, 3, 4, 5], 9, { posture: "sit" }));
      steps.push(S(PLAY, [5], 2, { duration: rand(0.2, 0.9), posture: "sit" }));
    }
    return steps;
  }

  stretchSteps(): Step[] {
    return [...this.toStand(), S("stretch", [0, 1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 5, 5, 0], 6, { posture: "stand" })];
  }

  napSteps(length = rand(25, 70)): Step[] {
    const snooze = (dt: number) => {
      this.energy = Math.min(100, this.energy + (dt * 100) / Math.max(20, length));
      this.zzzT += dt;
      if (this.zzzT > 1.6) {
        this.zzzT = 0;
        this.env.emit("zzz");
      }
    };
    const sleep = S(LIE, [4, 5], 0.6, { duration: length, onTick: snooze, posture: "lie", interruptible: false, maxTime: Infinity });
    const steps = [...this.toLie(), sleep, ...this.toStand()];
    if (Math.random() < 0.7) steps.push(...this.stretchSteps());
    return steps;
  }

  hopSteps(): Step[] {
    return [...this.toStand(), ...this.jumpSteps(() => this.facing * this.k(rand(0, 260)), -this.k(rand(650, 950)))];
  }

  /** vx is read at take-off (the facing may change before). */
  jumpSteps(vx: () => number, vy: number): Step[] {
    const launch = () => {
      this.vx = vx();
      this.vy = vy;
      if (this.vx) this.facing = this.vx > 0 ? 1 : -1;
      this.airborne = true;
      this.posture = "stand";
    };
    this.plan = "stand";
    return [
      S("jump", [0, 0], 10),
      S("jump", [1], 10, { onStart: launch, onTick: this.airFrame, until: () => !this.airborne, interruptible: false }),
      ...this.landSteps(false),
    ];
  }

  landSteps(air = true): Step[] {
    const steps: Step[] = [];
    if (air) steps.push(S("jump", [2], 10, { onTick: this.airFrame, until: () => !this.airborne, interruptible: false }));
    steps.push(S("jump", [4, 5], 10, { posture: "stand", interruptible: false }));
    return steps;
  }

  airFrame = () => {
    const s = this.step!;
    const near = this.env.ground() - this.y < this.k(45);
    s.frames = [this.vy < -this.k(150) ? 1 : this.vy > 0 && near ? 3 : 2];
  };

  // chase ---------------------------------------------------------------
  chaseSteps = (): Step[] => {
    const tick = () => {
      const c = this.env.cursor();
      if (!c) return;
      const dx = c.x - this.x;
      this.facing = dx > 0 ? 1 : -1;
      const s = this.step!;
      if (Math.abs(dx) > this.k(320)) [s.anim, s.fps, s.speed] = ["run", 16, RUN];
      else [s.anim, s.fps, s.speed] = ["walk", 19, WALK * 1.3];
    };
    const reached = () => {
      const c = this.env.cursor();
      return !c || Math.abs(c.x - this.x) < this.k(30) || this.hitWall;
    };
    const done = () => {
      this.beginPlan();
      this.chaseCooldown = rand(5, 12);
      this.energy -= 4;
      const c = this.env.cursor();
      const above = c ? this.env.ground() - c.y : 0;
      if (c && this.k(90) < above && above < this.k(900) && Math.abs(c.x - this.x) < this.k(200)) {
        const g = this.k(GRAVITY);
        const vy = -Math.sqrt(2 * g * Math.min(above, this.k(700)));
        const vx = (c.x - this.x) / Math.max(0.25, -vy / g);
        this.pushFront([...this.jumpSteps(() => vx, vy), ...this.idleSteps()]);
      } else this.pushFront([...this.playSteps(randint(1, 2)), ...this.sitSteps()]);
    };
    return [...this.toStand(), S("run", R6, 16, { speed: RUN, onTick: tick, until: reached, onEnd: done, maxTime: 9 })];
  };

  runAwaySteps = (): Step[] => {
    const start = () => {
      const c = this.env.cursor();
      this.facing = c && c.x > this.x ? -1 : 1;
      this.env.emit("exclaim");
    };
    return [
      ...this.toStand(),
      S("run", R6, 17, { speed: RUN * 1.3, onStart: start, duration: rand(1.2, 2.2), onWall: "turn" }),
      S("idle", zeros(8), 7),
      ...this.sitSteps(),
    ];
  };

  // ------------------------------------------------------------ brain
  decide() {
    this.beginPlan();
    if (this.energy < 25 && Math.random() < 0.75) {
      this.queue = this.napSteps();
      return;
    }
    const e = this.energy;
    const options: [() => Step[], number][] = [
      [() => this.idleSteps(), 22],
      [() => this.wanderSteps(), 30],
      [() => this.wanderSteps(true), e > 40 ? 7 : 2],
      [() => this.zoomiesSteps(), e > 60 ? 4 : 0],
      [() => this.sitSteps(), 16],
      [() => [...this.playSteps(), ...this.sitSteps()], 7],
      [() => this.stretchSteps(), 6],
      [() => this.hopSteps(), e > 30 ? 5 : 1],
      [() => this.napSteps(), e < 70 ? 3 : 0],
    ];
    let r = rand(0, options.reduce((a, [, w]) => a + w, 0));
    for (const [fn, w] of options) {
      r -= w;
      if (r <= 0 && w > 0) {
        this.queue = fn();
        return;
      }
    }
    this.queue = this.idleSteps();
  }

  pushFront(steps: Step[]) {
    this.queue.unshift(...steps);
  }

  interrupt(builder: () => Step[]) {
    this.posture = this.inferPosture();
    this.beginPlan();
    this.step = null;
    this.queue = builder();
  }

  startNext() {
    while (!this.queue.length) this.decide();
    const s = this.queue.shift()!;
    this.step = s;
    s.elapsed = 0;
    this.fi = 0;
    this.frameT = 0;
    this.hitWall = false;
    s.onStart?.();
  }

  runStep(dt: number) {
    if (!this.step) this.startNext();
    const s = this.step!;
    s.elapsed += dt;
    s.onTick?.(dt);

    if (s.speed && !this.airborne) {
      const [lo, hi] = this.env.bounds();
      let nx = this.x + this.facing * this.k(s.speed) * dt;
      if (nx <= lo || nx >= hi) {
        nx = Math.min(hi, Math.max(lo, nx));
        if (s.onWall === "turn") this.facing = -this.facing;
        else this.hitWall = true;
      }
      this.x = nx;
    }

    this.frameT += dt;
    const period = 1 / s.fps;
    while (this.frameT >= period) {
      this.frameT -= period;
      this.fi++;
    }
    const n = s.frames.length;
    let idx: number;
    let done: boolean;
    if (s.duration !== undefined || s.until) {
      idx = this.fi % n;
      done = (s.duration !== undefined && s.elapsed >= s.duration) || !!s.until?.();
    } else {
      done = this.fi >= n * s.loops;
      idx = done ? n - 1 : this.fi % n;
    }
    done ||= s.elapsed > s.maxTime;
    this.cur = [s.anim, s.frames[idx]!];

    if (done) {
      if (s.posture) this.posture = s.posture;
      this.step = null;
      s.onEnd?.();
    }
  }

  // ------------------------------------------------------------ loop
  tick(dt: number) {
    dt = Math.min(0.1, dt);
    const c = this.env.cursor();
    if (c && this.last) {
      const d = Math.hypot(c.x - this.last.x, c.y - this.last.y);
      this.cursorSpeed = this.cursorSpeed * 0.8 + (d / Math.max(dt, 1e-3)) * 0.2;
    }
    this.last = c && { ...c };

    if (this.held) return this.updateHeld(dt);
    this.physics(dt);
    if (c) {
      this.curiosity(c, dt);
      this.petting(c, dt);
    }
    this.runStep(dt);
    if (this.posture !== "lie") this.energy = Math.max(0, this.energy - (this.cur[0] === "run" ? 1.6 : 0.5) * dt);
  }

  physics(dt: number) {
    const ground = this.env.ground();
    if (!this.airborne && ground > this.y + 2) {
      this.airborne = true; // the floor dropped away (Dock hidden, screen changed)
      this.vx = this.vy = 0;
    }
    if (!this.airborne) {
      this.y = ground;
      return;
    }
    this.vy += this.k(GRAVITY) * dt;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    const [lo, hi] = this.env.bounds();
    if (this.x < lo || this.x > hi) {
      this.x = Math.min(hi, Math.max(lo, this.x));
      this.vx = -this.vx * 0.3;
    }
    if (this.y >= ground) {
      this.y = ground;
      this.airborne = false;
      this.vx = this.vy = 0;
    }
  }

  curiosity(c: { x: number; y: number }, dt: number) {
    this.chaseCooldown = Math.max(0, this.chaseCooldown - dt);
    if (!this.chase || this.chaseCooldown > 0) {
      this.interest = 0;
      return;
    }
    const dist = Math.hypot(c.x - this.x, c.y - (this.y - this.k(80)));
    if (this.cursorSpeed > 700 && dist < this.k(900)) this.interest += dt * (dist < this.k(400) ? 2 : 1);
    else this.interest = Math.max(0, this.interest - dt * 0.6);
    const s = this.step;
    const busy = !!s && (!s.interruptible || !!s.onEnd);
    if (this.interest > 0.9 && !busy && !this.airborne && this.posture !== "lie") {
      this.interest = 0;
      this.env.emit("exclaim");
      this.interrupt(this.chaseSteps);
    }
  }

  /** Cursor resting on the body. */
  over(c: { x: number; y: number }) {
    const [x0, y0, x1, y1] = this.bbox(this.cur);
    const u = this.unit;
    const left = this.facing > 0 ? this.x + x0 * u : this.x - x1 * u;
    return c.x >= left && c.x <= left + (x1 - x0) * u && c.y >= this.y + y0 * u && c.y <= this.y + y1 * u;
  }

  petting(c: { x: number; y: number }, dt: number) {
    const still = this.cursorSpeed < 400;
    const a = this.cur[0];
    if (still && !this.airborne && this.over(c) && (a === "idle" || a === SIT || a === LIE || a === PLAY)) this.petT += dt;
    else this.petT = Math.max(0, this.petT - dt * 2);
    this.override = null;
    if (this.petT > 0.8) {
      if (a === "idle") this.override = ["idle", 3]; // eyes closed, enjoying it
      else if (this.posture === "sit") this.override = ["purr", 3];
      this.petEmit += dt;
      if (this.petEmit > 0.7) {
        this.petEmit = 0;
        this.env.emit("heart");
        this.energy = Math.min(100, this.energy + 1);
      }
    }
  }

  // ------------------------------------------------------------ mouse
  grab() {
    this.held = true;
    this.heldT = 0;
    this.step = null;
    this.queue = [];
    this.airborne = false;
    this.override = null;
    this.dragV = [0, 0];
  }

  updateHeld(dt: number) {
    const c = this.env.cursor();
    this.heldT += dt;
    this.cur = ["scruff_dangle", Math.floor(this.heldT * 4) % 6];
    if (!c) return;
    const nx = c.x;
    const ny = c.y + this.k(135); // held by the scruff: feet hang this far below the hand
    if (dt > 0) {
      this.dragV[0] = this.dragV[0]! * 0.6 + ((nx - this.x) / dt) * 0.4;
      this.dragV[1] = this.dragV[1]! * 0.6 + ((ny - this.y) / dt) * 0.4;
    }
    this.x = nx;
    this.y = Math.min(ny, this.env.ground());
  }

  drop() {
    this.held = false;
    this.posture = "stand";
    this.airborne = true;
    const cap = this.k(1800);
    this.vx = Math.max(-cap, Math.min(cap, this.dragV[0]!));
    this.vy = Math.max(-cap, Math.min(cap, this.dragV[1]!));
    if (Math.abs(this.vx) > 30) this.facing = this.vx > 0 ? 1 : -1;
    this.step = null;
    this.beginPlan();
    this.queue = [...this.landSteps(), ...this.idleSteps()];
  }

  click() {
    const now = this.env.now();
    this.clicks = [...this.clicks.filter((t) => now - t < 1.6), now];
    if (this.airborne) return;
    if (this.clicks.length >= 4) {
      this.clicks = [];
      this.interrupt(this.runAwaySteps);
    } else if (this.cur[0] === LIE && this.posture === "lie") {
      this.env.emit("exclaim");
      this.energy = Math.max(this.energy, 45);
      this.interrupt(() => [...this.toStand(), ...this.stretchSteps(), ...this.idleSteps()]);
    } else {
      this.env.emit("heart");
      const r = Math.random();
      if (r < 0.4) this.interrupt(() => [...this.hopSteps(), ...this.idleSteps()]);
      else if (r < 0.75) this.interrupt(() => [...this.playSteps(1), ...this.sitSteps()]);
      else {
        this.env.emit("note");
        this.interrupt(() => this.idleSteps());
      }
    }
  }

  // ------------------------------------------------------------ menu
  forceNap() {
    if (!this.airborne && !this.held) this.interrupt(() => this.napSteps(rand(40, 90)));
  }
  wake() {
    if (this.posture === "lie" || this.cur[0] === LIE) this.interrupt(() => [...this.toStand(), ...this.stretchSteps()]);
  }
  comeHere() {
    if (!this.airborne && !this.held) this.interrupt(this.chaseSteps);
  }
}
