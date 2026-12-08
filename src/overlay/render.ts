// Draws the cat in its own small Pixi canvas (cell + padding for effects/transforms), moved with a CSS
// transform; redraws only when something visible changed. Applies animations.json transforms and
// effects (static props, bursts, continuous particles).
import { Application, Container, Sprite, Ticker, type Texture, type TextureSource } from "pixi.js";
import { frameTexture, loadSource } from "../sprites";
import type { EffectAttach, FrameSprite, SheetSprites, SpritesFile, Transform } from "../types/assets";
import type { DrawItem } from "../types/ipc";
import type { Cat } from "./cat";
import type { Clip } from "./clips";

export const PAD = 64; // art px of canvas around the cell, for effects and transforms

// Particle motion per effect id (art px, ms). Calibration knobs.
const MOTION: Record<string, { life: number; vx: number; vy: number; sway: number; jitter: [number, number] }> = {
  heart: { life: 1800, vx: 0, vy: -16, sway: 3, jitter: [8, 2] },
  dust: { life: 380, vx: -50, vy: -8, sway: 0, jitter: [4, 2] },
};
const DEFAULT_MOTION = { life: 1200, vx: 0, vy: -12, sway: 0, jitter: [0, 0] as [number, number] };
const BURST_LIFE = 900; // exclaim-style pop: rises a few px, holds, fades
const FADE = 0.35; // last fraction of a particle's life fades out

interface Sheet { kind: "object" | "effect"; key: string; frames: FrameSprite[]; textures: Texture[] }
interface Particle { sprite: Sprite; sheet: Sheet; burst: boolean; age: number; life: number; x0: number; y0: number; vx: number; vy: number; sway: number; phase: number }

const snap = (v: number) => Math.round(v * devicePixelRatio) / devicePixelRatio;

function transformState(c: Clip, frame: number, clipT: number, frameT0: number) {
  let dx = 0, dy = 0, sx = 1, sy = 1, deg = 0;
  let every = Infinity; // ms between visible changes while a time-based transform runs
  for (const t of (c.def.transforms ?? []) as Transform[]) {
    switch (t.type) {
      case "bob":
        dy -= t.amplitudePx * Math.abs(Math.sin((Math.PI * clipT) / t.periodMs));
        every = 0;
        break;
      case "breathe":
        if (location.search.includes("X3")) break; // TEMP-PERF
        sy *= 1 + (t.scaleY - 1) * (0.5 - 0.5 * Math.cos((2 * Math.PI * clipT) / t.periodMs));
        every = Math.min(every, 100);
        break;
      case "squash": {
        const start = t.atFrame === undefined ? 0 : frame === t.atFrame ? frameT0 : null;
        const e = start === null ? Infinity : clipT - start;
        if (e < t.durationMs) {
          const k = 1 - e / t.durationMs;
          sx *= 1 + (t.scaleX - 1) * k;
          sy *= 1 + (t.scaleY - 1) * k;
          every = 0;
        }
        break;
      }
      case "wobble":
        if (clipT < t.durationMs) {
          deg += t.angleDeg * Math.sin((2 * Math.PI * clipT) / t.periodMs) * (1 - clipT / t.durationMs);
          every = Math.min(every, 33);
        }
        break;
      case "swing":
        deg += t.angleDeg * Math.sin((2 * Math.PI * clipT) / t.periodMs);
        every = Math.min(every, 33);
        break;
      case "offset":
        dx += t.x;
        dy += t.y;
        break;
      case "rotate":
        deg += t.angleDeg;
        break;
      // "clip" and "speed" are baked into the clip (clips.ts)
    }
  }
  const h = c.ch.frameHeight;
  // Quantized so an unchanged look skips the redraw (1 art px, 1 cell row of scale, 0.5 deg).
  return { dx: Math.round(dx), dy: Math.round(dy), sx: Math.round(sx * h) / h, sy: Math.round(sy * h) / h, rot: (Math.round(deg * 2) / 2) * (Math.PI / 180), every };
}

export class CatRenderer {
  readonly app = new Application();
  private root = new Container();
  private back = new Container();
  private body = new Container();
  private sprite = new Sprite();
  private front = new Container();
  private sheets = new Map<string, Sheet>();
  private statics: { attach: EffectAttach; sheet: Sheet; sprite: Sprite }[] = [];
  private particles: Particle[] = [];
  private spawnAcc = new Map<EffectAttach, number>();
  private last = { key: "", pos: "", clip: null as Clip | null, frame: -1, unit: 0 };
  /** M4 hook: frame of a static object (e.g. "bowl" -> 1 = empty). */
  readonly staticFrame = new Map<string, number>();
  /** Global logical top-left of the cell as last drawn (hit region origin). */
  cellX = 0;
  cellY = 0;

  private constructor() {}

  static async create(sprites: SpritesFile, atlas: TextureSource): Promise<CatRenderer> {
    const r = new CatRenderer();
    await r.app.init({ width: 1, height: 1, backgroundAlpha: 0, resolution: devicePixelRatio, autoDensity: true, roundPixels: false, antialias: false, autoStart: false, powerPreference: "low-power" });
    // Perf (M5): Pixi's EventSystem and GC scheduler hang off Ticker.system, which runs rAF at 60 Hz
    // forever (wakes WebContent and the app's display link even while the cat sleeps). We render on
    // demand and use no Pixi events; the texture GC is moot (the sheets stay in use).
    Ticker.system.autoStart = false;
    Ticker.system.stop();
    // A WebGL context loss would need the decoded images freed below: start over instead.
    r.app.canvas.addEventListener("webglcontextlost", () => location.reload());
    document.body.appendChild(r.app.canvas);
    r.body.addChild(r.sprite);
    r.root.addChild(r.back, r.body, r.front);
    r.app.stage.addChild(r.root);
    const load = async (kind: Sheet["kind"], all: Record<string, SheetSprites>) => {
      for (const [key, s] of Object.entries(all)) {
        const src: TextureSource = await loadSource(s.image);
        r.sheets.set(key, { kind, key, frames: s.frames, textures: s.frames.map((f) => frameTexture(src, f)) });
      }
    };
    await load("object", sprites.objects);
    await load("effect", sprites.effects);
    for (const src of [atlas, ...new Set([...r.sheets.values()].map((s) => s.textures[0]!.source))]) r.toGpu(src);
    return r;
  }

  /** Uploads `source` now and frees its decoded copy (the atlas is ~22 MB of RGBA): Pixi reads it
   * again only to re-upload, i.e. after a context loss (handled by a reload) or its texture GC
   * (never runs: Ticker.system is stopped). */
  private toGpu(source: TextureSource) {
    this.app.renderer.texture.initSource(source);
    const res: unknown = source.resource;
    if (res instanceof ImageBitmap) res.close();
  }

  /** Draws `cat` if anything visible changed; `origin` = this window's global top-left. Returns ms until a redraw is needed. */
  present(cat: Cat, dt: number, origin: { x: number; y: number }): number {
    const p = cat.player;
    const c = p.clip;
    const ch = c.ch;
    const u = cat.unit;
    if (u !== this.last.unit) {
      const side = (ch.frameWidth + 2 * PAD) * u;
      this.app.renderer.resize(side, side, devicePixelRatio);
      this.last.unit = u;
      this.last.key = "";
    }
    if (c !== this.last.clip) this.rebuildStatics(c);
    if (c !== this.last.clip || p.frame !== this.last.frame) this.onFrame(c, p.frame);
    this.spawnContinuous(c, dt);
    this.stepParticles(dt);
    this.last.clip = c;
    this.last.frame = p.frame;

    const tf = transformState(c, p.frame, p.clipT, p.frameT0);
    tf.rot += (Math.round(((cat.mirrored ? -cat.tilt : cat.tilt) * 360) / Math.PI) * Math.PI) / 360; // M3 tilt, screen space, 0.5 deg steps
    this.cellX = snap(cat.x - ch.centerX * u);
    // bottom_edge (peek): the cell's bottom edge sits on the feet line (the ledge it peeks over)
    this.cellY = snap(cat.y - (c.def.anchor === "bottom_edge" ? ch.frameHeight : ch.baselineY) * u);
    const key = `${c.id}:${p.frame}|${cat.mirrored}|${tf.dx},${tf.dy},${tf.sx},${tf.sy},${tf.rot}`;
    if (key !== this.last.key || this.particles.length) {
      this.sprite.texture = c.textures[p.frame]!;
      this.sprite.position.set(...c.clipOffset);
      const [px, py] = c.def.anchor === "feet" ? [ch.centerX, ch.baselineY] : c.def.anchor === "top" ? [ch.centerX, 0] : [ch.centerX, ch.frameHeight / 2];
      this.body.pivot.set(px, py);
      this.body.position.set(px + tf.dx, py + tf.dy);
      this.body.scale.set(tf.sx, tf.sy);
      this.body.rotation = tf.rot;
      this.root.position.set(PAD * u + (cat.mirrored ? ch.frameWidth * u : 0), PAD * u);
      this.root.scale.set(cat.mirrored ? -u : u, u);
      this.app.render();
      this.last.key = key;
    }
    const pos = `${this.cellX - PAD * u - origin.x}px, ${this.cellY - PAD * u - origin.y}px`;
    if (pos !== this.last.pos) this.app.canvas.style.transform = `translate(${pos})`;
    this.last.pos = pos;
    if (this.particles.length) return 0;
    if (tf.every < 100) return tf.every;
    // Slow transforms (breathe): sleep until the quantized look actually changes (~3 wakes/s
    // while asleep instead of 10). Scans ahead in 25 ms steps.
    const look = (t: number) => {
      const o = transformState(c, p.frame, t, p.frameT0);
      return `${o.dx},${o.dy},${o.sx},${o.sy},${o.rot}`;
    };
    const now = look(p.clipT);
    for (let d = 25; d < 2000; d += 25) if (look(p.clipT + d) !== now) return d;
    return 2000;
  }

  /** The same scene as DrawItems for a secondary overlay (transforms other than offset/rotation dropped). */
  drawItems(cat: Cat): DrawItem[] {
    const p = cat.player;
    const c = p.clip;
    const ch = c.ch;
    const u = cat.unit;
    const tf = transformState(c, p.frame, p.clipT, p.frameT0);
    const items: DrawItem[] = [];
    // art-space box (left, top, w, h inside the cell) -> global, honoring mirroring
    const place = (ax: number, ay: number, w: number, h: number) => ({
      x: this.cellX + (cat.mirrored ? ch.frameWidth - ax - w : ax) * u,
      y: this.cellY + ay * u,
    });
    const rect = (t: Texture) => ({ x: t.frame.x, y: t.frame.y, w: t.frame.width, h: t.frame.height });
    const add = (sheet: DrawItem["sheet"], key: string, t: Texture, ax: number, ay: number, extra: Partial<DrawItem> = {}) =>
      items.push({ sheet, key, frame: rect(t), ...place(ax, ay, t.frame.width, t.frame.height), scale: u, mirrored: cat.mirrored, ...extra });
    for (const { attach, sheet, sprite } of this.statics) if (attach.layer === "back") add(sheet.kind, attach.id, sprite.texture, sprite.x - sprite.texture.frame.width / 2, sprite.y - sprite.texture.frame.height);
    const tex = c.textures[p.frame]!;
    add("character", c.def.source.row.split("/")[0]!, tex, c.clipOffset[0] + tf.dx, c.clipOffset[1] + tf.dy, tf.rot ? { rotation: cat.mirrored ? -tf.rot : tf.rot } : {});
    for (const { attach, sheet, sprite } of this.statics) if (attach.layer === "front") add(sheet.kind, attach.id, sprite.texture, sprite.x - sprite.texture.frame.width / 2, sprite.y - sprite.texture.frame.height);
    for (const q of this.particles) add(q.sheet.kind, q.sheet.key, q.sprite.texture, q.sprite.x - q.sprite.texture.frame.width / 2, q.sprite.y - q.sprite.texture.frame.height, { alpha: q.sprite.alpha });
    return items;
  }

  // ---------- effects ----------
  /** A one-off effect over the head (click heart, chase "!"), at the purr/startle rows' offsets. */
  pop(id: "heart" | "exclaim") {
    const c = this.last.clip;
    if (c) this.spawn(c, { kind: "effect", id, layer: "front", offset: id === "heart" ? [25, -150] : [35, -140], spawn: "burst" }, id === "exclaim");
  }

  private sheetOf(a: EffectAttach) {
    return this.sheets.get(a.id);
  }

  private rebuildStatics(c: Clip) {
    for (const s of this.statics) s.sprite.destroy();
    this.statics = [];
    this.spawnAcc.clear();
    const ch = c.ch;
    for (const a of c.def.effects ?? []) {
      const sh = this.sheetOf(a);
      if (!sh || a.spawn !== "static") continue;
      const sprite = new Sprite(sh.textures[this.staticFrame.get(a.id) ?? 0] ?? sh.textures[0]);
      sprite.anchor.set(0.5, 1); // effect/object frames are bottom-centred on the offset point
      sprite.position.set(ch.centerX + a.offset[0], ch.baselineY + a.offset[1]);
      (a.layer === "back" ? this.back : this.front).addChild(sprite);
      this.statics.push({ attach: a, sheet: sh, sprite });
    }
    this.last.key = "";
  }

  private onFrame(c: Clip, frame: number) {
    for (const a of c.def.effects ?? []) if (a.spawn === "burst" && (a.atFrame ?? 0) === frame) this.spawn(c, a, true);
  }

  private spawnContinuous(c: Clip, dt: number) {
    for (const a of c.def.effects ?? []) {
      if (a.spawn !== "continuous" || !a.ratePerSec) continue;
      let acc = (this.spawnAcc.get(a) ?? Math.random()) + (a.ratePerSec * Math.min(dt, 250)) / 1000;
      for (; acc >= 1; acc--) this.spawn(c, a, false);
      this.spawnAcc.set(a, acc);
    }
  }

  private spawn(c: Clip, a: EffectAttach, burst: boolean) {
    const sh = this.sheetOf(a);
    if (!sh) return;
    const m = MOTION[a.id] ?? DEFAULT_MOTION;
    const sprite = new Sprite(sh.textures[0]);
    sprite.anchor.set(0.5, 1);
    (a.layer === "back" ? this.back : this.front).addChild(sprite);
    const j = (r: number) => (Math.random() * 2 - 1) * r;
    this.particles.push({
      sprite, sheet: sh, burst, age: 0,
      life: burst ? BURST_LIFE : m.life * (0.8 + 0.4 * Math.random()),
      x0: c.ch.centerX + a.offset[0] + (burst ? 0 : j(m.jitter[0])),
      y0: c.ch.baselineY + a.offset[1] + (burst ? 0 : j(m.jitter[1])),
      vx: m.vx, vy: m.vy, sway: m.sway, phase: Math.random() * Math.PI * 2,
    });
  }

  private stepParticles(dt: number) {
    this.particles = this.particles.filter((q) => {
      q.age += dt;
      if (q.age >= q.life) {
        q.sprite.destroy();
        return false;
      }
      const s = q.age / 1000;
      const x = q.burst ? q.x0 : q.x0 + q.vx * s + q.sway * Math.sin(q.phase + s * 5);
      const y = q.burst ? q.y0 - 6 * Math.min(1, q.age / 150) : q.y0 + q.vy * s;
      q.sprite.position.set(Math.round(x), Math.round(y)); // whole art px: stays pixel-crisp
      const fadeFrom = q.life * (1 - FADE);
      q.sprite.alpha = q.age < fadeFrom ? 1 : 1 - (q.age - fadeFrom) / (q.life - fadeFrom);
      return true;
    });
  }
}

