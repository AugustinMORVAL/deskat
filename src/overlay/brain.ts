// Utility-AI behavior selector + behavior runner + interrupts (PLAN §4.1). Pure (no Pixi, no DOM).
//
// A behavior is a scored entry in the `behaviors` registry whose `run` is a generator: a small state
// machine over the cat API that yields Wait conditions. M3/M4 add entries with `register(...)` and
// preempt with `brain.interrupt(...)`; the selector never needs to change.
import { behaviorOn } from "./core";
import type { Activity, Needs, Traits } from "./needs";

/** What a behavior waits for: `until()` turns true, or `ms` elapses (whichever first). {} = next step. */
export interface Wait { until?: () => boolean; ms?: number }
export type Script = Generator<Wait, void, void>;
export type Gait = "walk" | "run" | "zoomies";

/** What behaviors drive (implemented by Cat in cat.ts). Geometry: global logical px, feet point. */
export interface CatApi {
  readonly x: number;
  readonly y: number;
  readonly mirrored: boolean; // true = facing left
  readonly unit: number; // logical px per art px
  readonly range: readonly [number, number]; // walkable feet-x range on the current platform
  readonly pose: string; // current animation id
  readonly grounded: boolean;
  goTo(id: string): Wait; // routed through the transition graph; resolves when reached (one-shots: finished)
  walkTo(x: number, gait?: Gait): Wait; // turns (with a pause) if needed, eases in/out, ends in idle
  face(left: boolean): Wait; // brief pause, then mirror
  hop(dx: number, dy?: number): Wait; // parabolic jump to (x+dx, y+dy)
  wait(ms: number): Wait;
}

export interface Platform { id: string; y: number; x0: number; x1: number; monitorId: string }
/** M4 hook: yarn, box, bowl, knick-knacks. Behaviors score on their presence/distance. */
export interface Toy { id: string; kind: string; x: number; y: number }

export interface Ctx {
  now: number; // performance.now()
  needs: Needs; // live (NEUTRAL when needs are disabled)
  traits: Traits;
  day: number; // -1 sleepy .. 1 lively (time of day)
  cursor: { x: number; y: number; dist: number; idleMs: number } | null; // null: no recent cursor near the cat's screen
  platform: Platform | null;
  toys: Toy[];
  activity: Activity;
}

export interface Behavior {
  id: string;
  /** Ongoing behaviors (rest, wander, watch) may be picked twice in a row and be switched away from mid-run. */
  loop?: boolean;
  score(c: Ctx): number; // <= 0 = not available now
  run(cat: CatApi, c: Ctx): Script;
}

export const behaviors: Behavior[] = [];
export const register = (...b: Behavior[]) => void behaviors.push(...b);

export const REPEAT_LOOP = 0.6; // ongoing behaviors may repeat, but a bit less eagerly
export const NOISE = 0.8; // score multiplier noise: s * (1 - NOISE/2 .. 1 + NOISE/2)

export function scoreAll(list: readonly Behavior[], c: Ctx, last: string, rnd = Math.random) {
  return list
    .filter((b) => behaviorOn(b.id)) // core mode: deferred behaviors stay registered but are never picked
    .map((b) => {
      const base = Math.max(0, b.score(c)) * (b.id !== last ? 1 : b.loop ? REPEAT_LOOP : 0);
      return { b, base, s: base * (1 - NOISE / 2 + NOISE * rnd()) };
    })
    .sort((a, b) => b.s - a.s);
}

/** Best behavior right now (never the same non-loop behavior as `last`), or null if none available. */
export function select(list: readonly Behavior[], c: Ctx, last: string, rnd = Math.random): Behavior | null {
  const top = scoreAll(list, c, last, rnd)[0];
  return top && top.s > 0 ? top.b : null;
}

/** Interrupt priorities: higher preempts lower (and equal). Autonomous behaviors run at AUTO. */
// QUIET (M5: full-screen app, meeting) outranks clicks, petting and menu requests; only a drag beats it.
export const PRIORITY = { AUTO: 0, WORLD: 10, USER: 20, QUIET: 25, DRAG: 30 } as const;

const TICK_MS: [number, number] = [1000, 2000];
const SWITCH_MARGIN = 1.5; // a running ongoing behavior yields only to something clearly better (noise-free scores)
const MIN_RUN_MS = 8000; // ...and only after it had time to show itself

interface Running { b: Behavior; priority: number; gen: Script; until?: () => boolean; deadline: number; since: number }

export class Brain {
  current: Running | null = null;
  last = ""; // last autonomously selected behavior
  top: { id: string; s: number }[] = []; // last scores, for the debug overlay
  private nextTick = 0;

  constructor(
    private cat: CatApi,
    private ctx: Ctx,
    private onTick: (c: Ctx) => void, // refresh needs/context before scoring
    private onInterrupt: () => void, // cancel the cat's current one-shot / motion
    private list: readonly Behavior[] = behaviors,
  ) {}

  /** Preempts the current behavior if `priority` >= its priority. Returns whether it started. */
  interrupt(b: Behavior, priority: number): boolean {
    if (!behaviorOn(b.id) || (this.current && this.current.priority > priority)) return false;
    this.stop();
    if (priority > PRIORITY.AUTO) this.onInterrupt();
    this.last = b.id; // what just ran counts for "never twice in a row"
    this.start(b, priority, this.ctx.now);
    return true;
  }

  stop() {
    this.current?.gen.return();
    this.current = null;
  }

  /** Runs the current script as far as it can go; returns ms until it needs another call. */
  update(now: number): number {
    if (now >= this.nextTick) this.tick(now);
    for (let guard = 0; this.current && guard < 50; guard++) {
      const r = this.current;
      if (!(r.until?.() || now >= r.deadline)) break;
      const step = r.gen.next();
      if (this.current !== r) continue; // the script itself interrupted/stopped
      if (step.done) {
        this.current = null;
        this.nextTick = Math.min(this.nextTick, now + 100 + Math.random() * 300); // short breather (0.1-0.4 s), then choose
        break;
      }
      r.until = step.value.until;
      r.deadline = step.value.ms !== undefined ? now + step.value.ms : step.value.until ? Infinity : now;
    }
    const d = this.current ? this.current.deadline - now : Infinity;
    return Math.max(0, Math.min(d, this.nextTick - now));
  }

  private tick(now: number) {
    this.nextTick = now + TICK_MS[0] + Math.random() * (TICK_MS[1] - TICK_MS[0]);
    this.ctx.now = now;
    this.onTick(this.ctx);
    const scored = scoreAll(this.list, this.ctx, this.last);
    this.top = scored.slice(0, 5).map((x) => ({ id: x.b.id, s: +x.s.toFixed(2) }));
    const best = scored[0];
    if (!best || best.s <= 0) return;
    const cur = this.current;
    if (cur) {
      if (cur.priority > PRIORITY.AUTO || !cur.b.loop || best.b === cur.b) return;
      if (now - cur.since < MIN_RUN_MS || best.base < Math.max(0.05, cur.b.score(this.ctx)) * SWITCH_MARGIN) return;
      this.stop();
    }
    this.last = best.b.id;
    this.start(best.b, PRIORITY.AUTO, now);
  }

  private start(b: Behavior, priority: number, now: number) {
    this.current = { b, priority, gen: b.run(this.cat, this.ctx), deadline: -Infinity, since: now };
  }
}
