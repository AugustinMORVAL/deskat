// The cat's body: position, facing, eased walking, parabolic jumps, falls, plus the pose player.
// Implements CatApi for behaviors. Geometry: global logical px; (x, y) = feet point (cell centerX, baselineY).
import type { CatApi, Gait, Platform, Wait } from "./brain";
import { STRIDE, eventFrame, type Clip } from "./clips";
import type { Activity } from "./needs";
import { launch } from "./platforms";
import { Player } from "./player";

const SPEED_JITTER = 0.15; // each walk picks its cruise speed within +-15%
const ACCEL_S: Record<Gait, number> = { walk: 0.45, run: 0.3 }; // seconds to cruise speed (and to brake)
const MIN_SPEED_ART = 12; // art px/s, so braking always arrives
const TURN_PAUSE_MS: [number, number] = [120, 250];
const GRAVITY_ART = 2600; // art px/s^2
const HOP_APEX_ART = 28; // apex height above the higher end of a jump
const POSE_TIMEOUT_MS = 20_000; // a behavior never hangs on a pose that cannot be reached

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const SLEEPY = new Set(["sleep", "lie_down_to_sleep"]);
const PLAY = new Set(["jump", "sit_swat"]);

interface Move { target: number; gait: Gait; v: number; vmax: number; dist: number; stride: number }
interface Air { vx: number; vy: number; vy0: number }

export class Cat implements CatApi {
  x = 0;
  y = 0;
  mirrored = false;
  unit = 0.5; // logical px per art px (zoom / monitor scale factor), set by main
  speedFactor = 1; // settings.speed x tiredness, set by main
  platform: Platform | null = null; // what the feet stand on (world.ts), set by main every step
  readonly player: Player<Clip>;
  readonly listeners: ((event: string, clip: Clip) => void)[] = []; // frame events (M3: swat_hit...)
  onUngrounded = () => {}; // the platform vanished or dropped below the feet
  pinned = false; // M4: body held in place by a behavior (hanging, climbing, startled): no ground following
  overhang = 0; // M4: art px `range` extends past the platform ends (walking offscreen to peek)
  bounds: () => [number, number] = () => [-Infinity, Infinity]; // feet-x limits in free flight (throws): the screen, set by main
  held = false; // M3: dragged by the scruff (see hold)
  tilt = 0; // M3: extra screen-space rotation (radians) about the clip's anchor: scruff pendulum, fall twist, stalk wiggle

  private move: Move | null = null;
  private turn: { ms: number; left: boolean } | null = null;
  // planned or in flight; free = not clamped to the platform (jumps between platforms, falls, throws), hang = catch a ledge at (tx, ty)
  private jump: { tx: number; ty: number; free?: boolean; hang?: boolean } | null = null;
  private air: Air | null = null;
  private landing = false;
  private crouching = false; // holding jump frame 0 (the crouch before a pounce), see crouch()

  constructor(private lib: ReadonlyMap<string, Clip>) {
    this.player = new Player(lib, "idle");
    this.player.onEvent = (name, clip) => {
      if (name === "take_off") this.takeOff();
      for (const l of this.listeners) l(name, clip);
    };
  }

  get pose() {
    return this.player.clip.id;
  }
  get grounded() {
    return !this.air && !this.jump;
  }
  get moving() {
    return !!(this.move || this.air);
  }
  get range(): [number, number] {
    const ch = this.player.clip.ch;
    const p = this.platform;
    if (!p) return [this.x, this.x];
    const lo = p.x0 + (ch.centerX - this.overhang) * this.unit;
    const hi = p.x1 - (ch.frameWidth - ch.centerX - this.overhang) * this.unit;
    return lo <= hi ? [lo, hi] : [(p.x0 + p.x1) / 2, (p.x0 + p.x1) / 2];
  }
  activity(): Activity {
    const id = this.pose;
    if (SLEEPY.has(id)) return "sleep";
    if (PLAY.has(id)) return "play";
    if (id === "run") return "run";
    if (id === "walk") return "walk";
    return "rest";
  }

  // ---------- CatApi ----------
  wait = (ms: number): Wait => ({ ms });

  goTo(id: string): Wait {
    this.release();
    this.move = null;
    if (!this.air) this.player.manual = false;
    return this.player.goTo(id) ? { until: () => this.player.at(id), ms: POSE_TIMEOUT_MS } : {};
  }

  face(left: boolean): Wait {
    this.release();
    if (left === this.mirrored && !this.turn) return {};
    this.turn = { ms: rand(...TURN_PAUSE_MS), left };
    return { until: () => !this.turn, ms: POSE_TIMEOUT_MS };
  }

  walkTo(x: number, gait: Gait = "walk"): Wait {
    this.release();
    const clip = this.lib.get(gait);
    if (!clip || !this.grounded) return {};
    const [lo, hi] = this.range;
    let target = Math.min(hi, Math.max(lo, x));
    const dir = Math.sign(target - this.x);
    if (Math.abs(target - this.x) < 1) return {};
    // Starts on gaitFrames[0]; when there is room, the distance is rounded so the walk ends on either
    // of the 2 frames closest to idle (whole cycles, or whole cycles + the offset to the 2nd one).
    const stride = STRIDE[gait]! * this.unit;
    const n = clip.frames.length;
    const cycle = stride * n;
    const [g0, g1 = g0] = clip.gaitFrames;
    const want = Math.abs(target - this.x);
    let best = -1;
    for (const off of [0, ((g1 - g0 + n) % n) * stride])
      for (let d = off || cycle; d <= want + cycle; d += cycle) {
        const t = this.x + dir * d;
        if (t >= lo && t <= hi && (best < 0 || Math.abs(d - want) < Math.abs(best - want))) best = d;
      }
    if (best > 0) target = this.x + dir * best;
    // Cruise speed = the clip's nominal fps times its stride: the art plays at its authored pace.
    const vmax = stride * (1000 / clip.durations[0]!) * rand(1 - SPEED_JITTER, 1 + SPEED_JITTER) * this.speedFactor;
    this.move = { target, gait, v: 0, vmax, dist: g0 * stride, stride };
    this.jump = null;
    this.turn = null;
    this.mirrored = target < this.x; // turn on the spot, no stop-and-pause (reads as fluid)
    this.player.goTo(gait);
    return { until: () => !this.move, ms: 120_000 };
  }

  /** Moves the target of the walk in progress (a chase following the cursor). False if not walking that way. */
  retarget(x: number): boolean {
    const m = this.move;
    if (!m || this.turn) return false;
    const [lo, hi] = this.range;
    const t = Math.min(hi, Math.max(lo, x));
    if (Math.sign(t - this.x) !== Math.sign(m.target - this.x)) return false;
    m.target = t;
    return true;
  }

  hop(dx: number, dy = 0): Wait {
    if (!this.grounded) return {};
    this.spring();
    const [lo, hi] = this.range;
    this.move = null;
    this.jump = { tx: Math.min(hi, Math.max(lo, this.x + dx)), ty: this.y + dy };
    if (!this.player.goTo("jump")) this.jump = null;
    return { until: () => !this.jump, ms: 10_000 };
  }

  /** M4: parabolic jump to any point (another platform, the cursor); `hang` catches the ledge with the paws at (tx, ty). */
  jumpTo(tx: number, ty: number, opts: { hang?: boolean; pose?: string } = {}): Wait {
    if (!this.grounded) return {};
    this.spring();
    this.move = null;
    this.jump = { tx, ty, free: true, hang: opts.hang };
    if (!this.player.goTo(opts.pose ?? "jump")) this.jump = null;
    return { until: () => !this.jump, ms: 10_000 };
  }

  /**
   * A crouch before a pounce, holding jump frame 0 (call from idle). The next hop/jumpTo
   * springs from it; any other command (or an interrupt) stands back up first.
   */
  crouch(): Wait {
    if (!this.grounded || this.pose !== "idle" || !this.player.goTo("jump")) return {};
    this.player.manual = true;
    this.crouching = true;
    return {};
  }
  /** Leaves a held crouch for a jump: the jump clip plays on from frame 0 to take_off. */
  private spring() {
    if (this.crouching) [this.crouching, this.player.manual] = [false, false];
  }
  /** Leaves a held crouch for anything else: back to idle (jump -> idle is a graph edge). */
  private release() {
    if (!this.crouching) return;
    this.crouching = false;
    this.player.force("idle");
  }

  /** M4: re-entry from offscreen (never on screen): stops motion and physics, stands at (x, y). */
  place(x: number, y: number) {
    this.crouching = false;
    this.move = this.turn = this.air = this.jump = null;
    this.landing = this.pinned = false;
    [this.x, this.y] = [x, y];
    this.player.force("idle");
  }

  // ---------- control from main / interrupts ----------
  /** A higher-priority interrupt: drop motion and leave the current one-shot now (physics continue). */
  preempt() {
    this.release();
    this.move = null;
    this.turn = null;
    if (!this.air) {
      this.jump = null;
      this.landing = false;
    }
    this.player.preempt();
  }

  /** Platform gone or let go: fall with gravity from the current spot (thrown at vx, vy), land on whatever is below. */
  fall(vx = 0, vy = 0) {
    if (this.air) return;
    this.crouching = false;
    this.pinned = false;
    this.move = null;
    this.turn = null;
    this.jump = { tx: this.x, ty: Infinity, free: true };
    const land = eventFrame(this.lib.get("jump")!, "land");
    this.player.force("jump", Math.max(0, land - 1));
    this.player.manual = true;
    this.air = { vx, vy, vy0: 0 };
    if (Math.abs(vx) > 30 * this.unit) this.mirrored = vx < 0;
  }

  /** M3 drag: held by the scruff, the body follows the cursor (interact.ts): no motion, no physics. */
  hold(on: boolean) {
    this.release();
    this.held = on;
    this.move = this.turn = this.air = this.jump = null;
    this.landing = false;
  }

  /** Advances body + pose; returns ms until the next needed update (0 = every display frame). */
  update(dt: number): number {
    const s = Math.min(dt, 100) / 1000; // a suspended window must not teleport the cat
    const p = this.player;
    if (this.held) return p.update(dt); // M3: interact.ts places it
    if (this.air) return this.fly(dt, s);
    if (this.landing && p.done) {
      this.landing = false;
      this.jump = null;
      p.goTo("idle");
    }
    let next = Infinity;
    if (this.turn && p.settled()) {
      this.turn.ms -= dt;
      if (this.turn.ms <= 0) {
        this.mirrored = this.turn.left;
        this.turn = null;
        if (this.move) p.goTo(this.move.gait);
      } else next = this.turn.ms;
    }
    const m = this.move;
    if (m && !this.turn && p.clip.id === m.gait) {
      const rem = Math.abs(m.target - this.x);
      const accel = m.vmax / ACCEL_S[m.gait];
      // ease-in (bounded acceleration) and ease-out (brake so we stop exactly on target)
      m.v = Math.max(MIN_SPEED_ART * this.unit, Math.min(m.vmax, m.v + accel * s, Math.sqrt(2 * accel * rem)));
      let step = Math.min(rem, m.v * s);
      if (rem - step < 0.01) step = rem; // arrive exactly, so the last frame is the planned stop frame
      this.x += Math.sign(m.target - this.x) * step;
      m.dist += step;
      p.manual = true;
      p.update(dt);
      // Frame tied to distance travelled, not time: no foot sliding at any speed.
      p.setFrame(Math.floor(m.dist / m.stride + 1e-6) % p.clip.durations.length);
      if (step === rem) {
        this.move = null;
        p.manual = false;
        p.goTo("idle");
      }
      next = 0;
    } else next = Math.min(next, p.update(dt));
    // Ground following: ride a rising platform, fall when it drops away or vanishes.
    const gy = this.platform?.y;
    if (!this.jump && !this.pinned) {
      if (gy === undefined || gy > this.y + 1) this.onUngrounded();
      else if (gy < this.y) this.y = gy;
    }
    return next;
  }

  private takeOff() {
    if (this.air) return;
    const plan = this.jump ?? { tx: this.x + (this.mirrored ? -30 : 30) * this.unit, ty: this.y };
    this.jump = plan;
    const l = launch(this.x, this.y, plan.tx, plan.ty, GRAVITY_ART * this.unit, HOP_APEX_ART * this.unit);
    this.air = { vx: l.vx, vy: l.vy, vy0: -l.vy };
    this.pinned = false;
    if (plan.tx !== this.x) this.mirrored = plan.tx < this.x;
    this.player.manual = true;
  }

  private fly(dt: number, s: number): number {
    const a = this.air!;
    const p = this.player;
    a.vy += GRAVITY_ART * this.unit * s;
    this.x += a.vx * s;
    this.y += a.vy * s;
    const j = this.jump;
    const [lo, hi] = j?.free ? this.bounds() : this.range;
    if (this.x < lo || this.x > hi) {
      this.x = Math.min(hi, Math.max(lo, this.x));
      if (j?.free) a.vx = -a.vx * 0.3; // a throw bounces off the screen edge
    }
    p.update(dt);
    if (j?.hang && a.vy > 0 && this.y >= j.ty) {
      // Caught the ledge: hang there (the behavior climbs up or drops).
      [this.x, this.y] = [j.tx, j.ty];
      this.air = this.jump = null;
      this.pinned = true;
      p.force("hang");
      return 0;
    }
    const takeOff = Math.max(0, eventFrame(p.clip, "take_off"));
    const land = eventFrame(p.clip, "land");
    const gy = this.platform?.y;
    if (gy !== undefined && a.vy > 0 && this.y >= gy) {
      // Touchdown: the physics fire the `land` frame (and its squash), then the clip plays out.
      this.y = gy;
      this.air = null;
      this.landing = true;
      p.manual = false;
      if (land >= 0) p.setFrame(land);
      return 0;
    }
    if (land > takeOff) {
      // Airborne frames take_off..land-1 follow the arc: rising, apex, falling.
      const k = land - takeOff;
      const frac = a.vy0 ? Math.min(0.999, Math.max(0, (a.vy / a.vy0 + 1) / 2)) : 0.999;
      p.setFrame(takeOff + Math.floor(frac * k));
    }
    return 0;
  }
}
