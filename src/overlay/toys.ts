// Toys (PLAN §5.3): yarn ball, cardboard box, food bowl, knick-knacks. A tiny shared physics step
// (gravity, platform collision, bounce, rolling friction), riding on moving windows, DOM rendering
// (one small canvas per sprite layer: behind or in front of the cat's canvas), flicking with the
// mouse, hit regions and DrawItems for secondary monitors. Geometry: global logical px; a toy's (x, y)
// is the bottom-centre of its opaque pixels (y = the surface it rests on).
import type { FrameSprite, SheetSprites, SpritesFile } from "../types/assets";
import type { DrawItem, HitRegion, MonitorInfo } from "../types/ipc";
import type { Toy } from "./brain";
import { platformUnder, type Plat } from "./platforms";
import { world } from "./world";

// ---------- physics (pure; scripts/world.check.ts) ----------
export interface Body { x: number; y: number; vx: number; vy: number; rot: number; vrot: number; rest: boolean; ghost: boolean; bounce: number; friction: number; rolled: number }

export const TOY_G = 2200; // art px/s^2 (the cat uses 2600: toys feel a bit floatier)
const BOUNCE_MIN = 70; // art px/s: slower impacts stop dead
const STOP = 6; // art px/s: rolling slower than this stops

/** One step of `s` seconds; `u` = logical px per art px. Returns the platform it rests on or hit, else null. */
export function stepBody(b: Body, s: number, plats: readonly Plat[], u: number): Plat | null {
  if (b.rest && !b.ghost) {
    const p = platformUnder(plats, b.x, b.y);
    if (p && p.y <= b.y + 1) {
      b.y = p.y;
      if (b.vx) {
        b.vx *= Math.exp(-b.friction * s);
        if (Math.abs(b.vx) < STOP * u) b.vx = 0;
        b.x += b.vx * s;
        b.rolled += b.vx * s;
      }
      return p;
    }
    b.rest = false; // its surface moved away, vanished, or it rolled off the end: fall
  }
  const y0 = b.y;
  b.vy += TOY_G * u * s;
  b.x += b.vx * s;
  b.y += b.vy * s;
  b.rot += b.vrot * s;
  b.rolled += b.vx * s;
  if (b.ghost) return null;
  const p = platformUnder(plats, b.x, y0);
  if (!p || b.vy <= 0 || b.y < p.y) return null;
  b.y = p.y;
  if (b.vy > BOUNCE_MIN * u && b.bounce > 0) {
    b.vy = -b.vy * b.bounce;
    b.vrot *= 0.5;
  } else {
    b.vy = 0;
    b.vrot = 0;
    b.rot = 0;
    b.rest = true;
  }
  return p;
}

// ---------- toys ----------
export type ToyKind = "yarn" | "box" | "bowl" | "pen" | "mug" | "sock";
export const KNICKS: ToyKind[] = ["pen", "mug", "sock"];
const SHEETS: Record<ToyKind, string[]> = { yarn: ["yarn"], box: ["box_back", "box_front"], bowl: ["bowl"], pen: ["pen"], mug: ["mug"], sock: ["sock"] };
const FEEL: Record<ToyKind, { bounce: number; friction: number }> = {
  yarn: { bounce: 0.55, friction: 0.9 },
  box: { bounce: 0.15, friction: 10 },
  bowl: { bounce: 0.2, friction: 10 },
  pen: { bounce: 0.3, friction: 6 },
  mug: { bounce: 0.2, friction: 6 },
  sock: { bounce: 0.1, friction: 8 },
};
const YARN_FRAME_ART = 12; // art px rolled per yarn frame (3 frames ~ one turn of a 36 px ball)
const FADE_MS = 600;
const MAX_FLICK = 2500; // logical px/s

export interface ToyObj extends Toy, Body {
  kind: ToyKind;
  frame: number;
  held: boolean;
  knocked: { t: number; y: number } | null; // pushed off a ledge: falls through everything once below it
  expires: number; // performance.now() ms when it starts fading (Infinity = never)
  fade: number; // ms into the fade-out, 0 = not fading
  busy: boolean; // in use by the cat (box occupied, bowl being eaten from): never expires meanwhile
  empty: boolean; // bowl
  plat: Plat | null; // surface it rests on (last step)
  ride: { id: number; x: number; y: number } | null;
  els: HTMLCanvasElement[];
  drawn: string[];
}

interface Sheet { s: SheetSprites; img: HTMLImageElement }

export class Toys {
  /** The cat's clip draws this toy right now (box while sitting in it, bowl while eating): hide ours. */
  hidden: (t: ToyObj) => boolean = () => false;
  private sheets = new Map<string, Sheet>();
  private sent = new Map<string, FrameSprite>(); // masks Rust already has, per region id
  private n = 0;

  constructor(
    private zoom: () => number,
    private origin: () => { x: number; y: number },
    private layers: { back: HTMLElement; front: HTMLElement },
    private onCapture: (on: boolean) => void,
    private wake: () => void,
  ) {}

  get list(): ToyObj[] {
    return world.toys as ToyObj[];
  }

  async load(sprites: SpritesFile, gen: string) {
    for (const [key, s] of Object.entries(sprites.objects)) {
      const img = new Image();
      img.src = gen + s.image;
      await img.decode();
      this.sheets.set(key, { s, img });
    }
  }

  unitAt(x: number, y: number) {
    return this.zoom() / world.monitorAt(x, y - 1).scaleFactor;
  }

  spawn(kind: ToyKind, x: number, y: number, vx = 0, vy = 0, lifeMs = Infinity): ToyObj {
    const t: ToyObj = {
      id: `${KNICKS.includes(kind) ? "knick" : kind}-${++this.n}`, kind, x, y, vx, vy, rot: 0, vrot: 0, rest: false, ghost: false, rolled: 0, ...FEEL[kind],
      frame: 0, held: false, knocked: null, expires: performance.now() + lifeMs, fade: 0, busy: false, empty: false, plat: null, ride: null, els: [], drawn: [],
    };
    t.els = SHEETS[kind].map((key, i) => {
      const el = document.createElement("canvas");
      el.style.cssText = "image-rendering:pixelated;pointer-events:auto;cursor:grab";
      el.addEventListener("pointerdown", (e) => this.grab(t, el, e));
      (i === 0 ? this.layers.back : this.layers.front).appendChild(el);
      return el;
    });
    this.list.push(t);
    this.wake();
    return t;
  }

  remove(t: ToyObj) {
    for (const el of t.els) el.remove();
    const i = this.list.indexOf(t);
    if (i >= 0) this.list.splice(i, 1);
    this.sent.delete(t.id);
  }

  /** A swat or a push: `dir` = +1 right / -1 left, speeds in art px/s. */
  hit(t: ToyObj, dir: number, vx: number, vy: number, knock = false) {
    const u = this.unitAt(t.x, t.y);
    t.vx = dir * vx * u;
    t.vy = -vy * u;
    t.rest = false;
    if (knock) {
      t.knocked = { t: performance.now(), y: t.y };
      t.vrot = dir * (5 + Math.random() * 5);
      t.friction = 0.6;
      t.bounce = 0;
    }
    this.wake();
  }

  /** Advances all toys; returns ms until the next needed update (0 = every frame). */
  step(now: number, dt: number): number {
    const s = Math.min(dt, 50) / 1000;
    let next = Infinity;
    const bottom = Math.max(...world.monitors.map((m) => m.frame.y + m.frame.h));
    for (const t of [...this.list]) {
      const u = this.unitAt(t.x, t.y);
      // ride a moving window
      const r = t.rest && t.plat?.winId !== undefined ? world.shown.get(t.plat.winId) : undefined;
      if (r && t.ride && t.ride.id === t.plat!.winId) {
        t.x += r.x - t.ride.x;
        t.y += r.y - t.ride.y;
      }
      t.ride = r ? { id: t.plat!.winId!, x: r.x, y: r.y } : null;
      if (!t.held) {
        const px = t.x;
        const hit = stepBody(t, s, world.platforms, u);
        if (hit || t.rest) t.plat = hit;
        if (!t.ghost && !world.onScreen(t.x, t.y - 2) && world.onScreen(px, t.y - 2)) {
          t.x = px; // the screen's side edge: bounce back
          t.vx = -t.vx * 0.5;
        }
        if (t.knocked && (t.y > t.knocked.y + 6 * u || now - t.knocked.t > 3000)) t.ghost = true;
      }
      if (t.kind === "yarn") t.frame = ((Math.floor(t.rolled / (YARN_FRAME_ART * u)) % 3) + 3) % 3;
      if (t.y > bottom + 300 || t.fade >= FADE_MS) {
        this.remove(t);
        continue;
      }
      if (t.busy) t.expires = Math.max(t.expires, now + 5000);
      if (now >= t.expires && !t.held) t.fade += dt;
      const moving = t.held || !t.rest || t.vx !== 0 || t.fade > 0 || (r && t.ride && (r.x !== t.ride.x || r.y !== t.ride.y));
      next = Math.min(next, moving ? 0 : t.expires - now);
    }
    this.render();
    return Math.max(0, next);
  }

  // ---------- drawing ----------
  private frameOf(t: ToyObj, layer: number) {
    const sh = this.sheets.get(SHEETS[t.kind][layer]!)!;
    const f = sh.s.frames[t.kind === "bowl" ? (t.empty ? 1 : 0) : t.frame] ?? sh.s.frames[0]!;
    return { sh, f };
  }
  /** Global top-left of a layer's frame: frame centred on x, opaque bottom on y. */
  private place(t: ToyObj, f: FrameSprite, u: number) {
    const snap = (v: number) => Math.round(v * devicePixelRatio) / devicePixelRatio;
    return { x: snap(t.x - (f.w / 2) * u), y: snap(t.y - (f.bbox?.[3] ?? f.h) * u) };
  }
  private alpha = (t: ToyObj) => 1 - Math.min(1, t.fade / FADE_MS);

  private render() {
    const o = this.origin();
    for (const t of this.list) {
      const u = this.unitAt(t.x, t.y);
      const hide = this.hidden(t);
      t.els.forEach((el, i) => {
        const { sh, f } = this.frameOf(t, i);
        const at = this.place(t, f, u);
        const w = Math.round(f.w * u * devicePixelRatio);
        const h = Math.round(f.h * u * devicePixelRatio);
        if (el.width !== w || el.height !== h || el.dataset.f !== `${f.x},${f.y}`) {
          el.width = w;
          el.height = h;
          el.style.width = `${w / devicePixelRatio}px`;
          el.style.height = `${h / devicePixelRatio}px`;
          const c = el.getContext("2d")!;
          c.imageSmoothingEnabled = false;
          c.clearRect(0, 0, w, h);
          c.drawImage(sh.img, f.x, f.y, f.w, f.h, 0, 0, w, h);
          el.dataset.f = `${f.x},${f.y}`;
        }
        const key = `${at.x - o.x},${at.y - o.y},${t.rot.toFixed(2)},${this.alpha(t).toFixed(2)},${hide}`;
        if (key === t.drawn[i]) return;
        t.drawn[i] = key;
        el.style.transform = `translate(${at.x - o.x}px, ${at.y - o.y}px) rotate(${t.rot}rad)`;
        el.style.opacity = `${this.alpha(t)}`;
        el.style.display = hide ? "none" : "";
      });
    }
  }

  /** Toys overlapping monitor `m`, as DrawItems for its secondary overlay (`back` = behind the cat). */
  drawItems(m: MonitorInfo, layer: "back" | "front"): DrawItem[] {
    const items: DrawItem[] = [];
    for (const t of this.list) {
      if (this.hidden(t)) continue;
      const u = this.unitAt(t.x, t.y);
      t.els.forEach((_, i) => {
        if ((i === 0) !== (layer === "back")) return;
        const { f } = this.frameOf(t, i);
        const at = this.place(t, f, u);
        const fr = m.frame;
        if (at.x > fr.x + fr.w || at.x + f.w * u < fr.x || at.y > fr.y + fr.h || at.y + f.h * u < fr.y) return;
        items.push({ sheet: "object", key: SHEETS[t.kind][i]!, frame: { x: f.x, y: f.y, w: f.w, h: f.h }, ...at, scale: u, mirrored: false, ...(t.rot ? { rotation: t.rot } : {}), ...(t.fade ? { alpha: this.alpha(t) } : {}) });
      });
    }
    return items;
  }

  /** Changes whenever a toy hit region moved or changed frame. */
  hitKey(): string {
    return `${this.zoom()}:` + this.list.map((t) => (this.hidden(t) || t.ghost ? "" : `${t.id}${Math.round(t.x)},${Math.round(t.y)},${t.frame}${t.empty}`)).join("|"); // zoom: scale changes too
  }
  /** Hit regions (masks only when Rust doesn't have that frame yet). */
  hitRegions(): HitRegion[] {
    const out: HitRegion[] = [];
    for (const t of this.list) {
      if (this.hidden(t) || t.ghost) continue;
      const u = this.unitAt(t.x, t.y);
      const { f } = this.frameOf(t, 0);
      const at = this.place(t, f, u);
      const fresh = this.sent.get(t.id) !== f;
      out.push({ id: t.id, ...at, scale: u, mirrored: false, maskW: f.w, maskH: f.h, ...(fresh ? { mask: f.mask } : {}) });
      this.sent.set(t.id, f);
    }
    return out;
  }

  // ---------- grab and flick ----------
  private grab(t: ToyObj, el: HTMLCanvasElement, e: PointerEvent) {
    if (t.ghost || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    this.onCapture(true);
    const o = this.origin();
    const g = (ev: PointerEvent) => ({ x: ev.clientX + o.x, y: ev.clientY + o.y, t: performance.now() });
    const p0 = g(e);
    const off = { x: t.x - p0.x, y: t.y - p0.y };
    let samples = [p0];
    let moved = 0;
    t.held = true;
    t.rest = false;
    t.vx = t.vy = 0;
    el.style.cursor = "grabbing";
    const move = (ev: PointerEvent) => {
      const p = g(ev);
      moved = Math.max(moved, Math.hypot(p.x - p0.x, p.y - p0.y));
      samples = [...samples.filter((q) => p.t - q.t < 90), p];
      [t.x, t.y] = [p.x + off.x, p.y + off.y];
      this.wake();
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.style.cursor = "grab";
      this.onCapture(false);
      t.held = false;
      const u = this.unitAt(t.x, t.y);
      const a = samples[0]!;
      const b = samples.at(-1)!;
      const dt = (b.t - a.t) / 1000;
      if (moved < 4) {
        // a click: a little pop
        t.vx = (Math.random() - 0.5) * 200 * u;
        t.vy = -350 * u;
      } else if (dt > 0) {
        const clamp = (v: number) => Math.max(-MAX_FLICK, Math.min(MAX_FLICK, v));
        t.vx = clamp((b.x - a.x) / dt);
        t.vy = clamp((b.y - a.y) / dt);
      }
      if (t.kind === "yarn" || KNICKS.includes(t.kind)) t.vrot = t.kind === "yarn" ? 0 : t.vx / (40 * u);
      this.wake();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    this.wake();
  }
}
