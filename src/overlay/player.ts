// Animation player: plays animations.json clips (durations, loop/one_shot, frame events) and routes
// every pose change through the transition graph, finishing one-shots unless preempted.
import { animOn } from "./core";
import { findPath } from "./graph";
import type { AnimationDef } from "../types/assets";

/** What the player needs of a clip (clips.ts builds the full Clip with art). */
export interface PlayClip {
  id: string;
  def: AnimationDef;
  durations: number[]; // ms per resolved frame, `speed` transform applied
  loop: boolean;
  events: string[][]; // event names per frame
}

export class Player<C extends PlayClip = PlayClip> {
  clip: C;
  frame = 0;
  private t = 0; // ms into the current frame
  clipT = 0; // ms since the clip started (drives transforms)
  frameT0 = 0; // clipT when the current frame was entered (squash `atFrame`)
  done = false; // one-shot reached its end and holds its last frame
  manual = false; // frames driven from outside (distance-driven gait, jump flight)
  private preempted = false;
  private queue: string[] = [];
  private durs: number[] = []; // this cycle's durations (clip.durations with `vary` applied)
  onEvent: (name: string, clip: C) => void = () => {};

  constructor(private lib: ReadonlyMap<string, C>, start: string) {
    this.clip = lib.get(start)!;
    this.roll();
  }

  /** At `id` with nothing queued, and (if one-shot) finished. */
  at(id: string) {
    return this.clip.id === id && this.settled();
  }
  settled() {
    return this.queue.length === 0 && (this.clip.loop || this.done);
  }

  /** Routes to `id` by the shortest path through allowed animations (core.ts); replays a finished one-shot. False if unreachable. */
  goTo(id: string): boolean {
    if (id === this.clip.id) {
      this.queue = [];
      if (!this.clip.loop && (this.done || this.preempted)) this.start(this.clip);
      return true;
    }
    // Core mode: never route to or through an animation that is off.
    const from = this.clip.id;
    const path = animOn(id) ? findPath((c) => (c === from || animOn(c) ? this.lib.get(c)?.def.transitions : undefined), from, id) : null;
    if (!path) {
      console.warn(`no transition path ${from} -> ${id}`);
      return false;
    }
    this.queue = path.slice(1);
    this.advance();
    return true;
  }

  /** Higher-priority interrupt: the current one-shot may be left right away. */
  preempt() {
    this.preempted = true;
    this.manual = false;
    this.advance();
  }

  /** Jumps straight to a clip, bypassing the graph (physical events only: falls). */
  force(id: string, frame = 0) {
    this.queue = [];
    this.start(this.lib.get(id)!);
    if (frame) this.setFrame(frame);
  }

  setFrame(i: number) {
    if (i === this.frame) return;
    this.frame = i;
    this.t = 0;
    this.frameT0 = this.clipT;
    for (const e of this.clip.events[i] ?? []) this.onEvent(e, this.clip);
  }

  /** Advances time; returns ms until the next frame change (Infinity when nothing is scheduled). */
  update(dt: number): number {
    this.clipT += dt;
    if (!this.manual && !this.done) {
      this.t += dt;
      const n = this.durs.length;
      for (let guard = 0; this.t >= this.durs[this.frame]! && guard < 64; guard++) {
        const over = this.t - this.durs[this.frame]!;
        if (this.frame === n - 1 && !this.clip.loop) {
          this.done = true;
          break;
        }
        if (this.frame === n - 1) this.roll();
        this.setFrame((this.frame + 1) % n);
        this.t = over;
      }
    }
    this.advance();
    return this.manual || this.done ? Infinity : this.durs[this.frame]! - this.t;
  }

  private roll() {
    const d = [...this.clip.durations];
    for (const v of this.clip.def.vary ?? []) {
      const on = Math.random() < (v.p ?? 1);
      const k = v.scale ? v.scale[0] + Math.random() * (v.scale[1] - v.scale[0]) : 1;
      for (let i = v.from; i <= v.to; i++) d[i] = on ? d[i]! * k : 0;
    }
    this.durs = d;
  }

  private advance() {
    while (this.queue.length && (this.clip.loop || this.done || this.preempted)) this.start(this.lib.get(this.queue.shift()!)!);
  }

  private start(c: C) {
    this.clip = c;
    this.frame = -1;
    this.t = this.clipT = 0;
    this.done = this.preempted = this.manual = false;
    this.roll();
    this.setFrame(0);
  }
}
