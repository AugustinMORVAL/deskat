// M1 overlay: the cat idles and walks back and forth on the ground line (Dock top) of a transparent,
// full-monitor window. No brain yet (M2): a tiny rest / turn / walk loop.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Application, Sprite, type Texture } from "pixi.js";
import animationsJson from "../data/animations.json";
import { frameTexture, loadSource, loadSprites, maskBits, resolveAnim, type ResolvedAnim } from "../sprites";
import type { AnimationsFile } from "../types/assets";
import type { HitRegion, OverlayInfo } from "../types/ipc";

// Integer zoom 1..3 (a setting in M5). 1 art px = ZOOM *physical* px, so on Retina the cat is drawn
// at native pixel size (user decision) and stays pixel-sharp; positions snap to the physical grid.
const ZOOM = 1;
const scale = () => ZOOM / devicePixelRatio; // logical points per art px
const snap = (v: number) => Math.round(v * devicePixelRatio) / devicePixelRatio;
// Ground distance covered by one walk frame, in art px. Measured from the walk row: the planted paw
// near baselineY slides back ~1-5 px between frames (the generated cycle is not perfectly regular).
// Calibration knob: raise it if the paws look like they slide backwards, lower it if forwards.
const WALK_PX_PER_FRAME = 5;
const SPEED_JITTER = 0.15; // each walk picks its cruise speed within +-15%
const ACCEL_S = 0.45; // seconds to reach cruise speed (and to brake from it)
const MIN_SPEED = 6; // logical px/s, so braking always arrives
const REST_MS: [number, number] = [2500, 9000];
const TURN_PAUSE_MS: [number, number] = [250, 550];
const MIN_WALK = 80; // logical px

const rand = (a: number, b: number) => a + Math.random() * (b - a);

// ---------- host: Tauri, or a plain browser tab for debugging ----------
const inTauri = "__TAURI_INTERNALS__" in window;
const fakeInfo = (): OverlayInfo => {
  const frame = { x: 0, y: 0, w: innerWidth, h: innerHeight };
  return { monitor: { frame, workArea: frame, scaleFactor: devicePixelRatio }, groundY: innerHeight - 70 };
};
const sendHitRegion = (region: HitRegion | null) => {
  if (inTauri) invoke("set_hit_region", { region }).catch((e) => console.error("set_hit_region", e));
};
let info = inTauri ? await invoke<OverlayInfo>("overlay_info") : fakeInfo();

// ---------- assets ----------
const sprites = await loadSprites();
const byId = new Map((animationsJson as AnimationsFile).animations.map((d) => [d.id, d]));
const clip = (id: string) => {
  const r = resolveAnim(byId.get(id)!, sprites);
  if (typeof r === "string") throw new Error(r);
  return { ...r, textures: [] as Texture[] };
};
const clips = { idle: clip("idle"), walk: clip("walk") };
const ch = clips.idle.ch;
const source = await loadSource(ch.image);
for (const c of Object.values(clips)) c.textures = c.frames.map((f) => frameTexture(source, f));

// Walk frame whose silhouette best matches idle frame 0 (mask IoU): walks start and end on it, so
// idle <-> walk never snaps between unrelated poses even though the art has no stop/start frames.
const gaitFrame = (() => {
  const idle = maskBits(clips.idle.masks[0]!);
  let best = 0;
  let bestIou = -1;
  clips.walk.masks.forEach((m, i) => {
    const b = maskBits(m);
    let and = 0;
    let or = 0;
    for (let j = 0; j < b.length; j++) {
      and += idle[j]! & b[j]!;
      or += idle[j]! | b[j]!;
    }
    if (and / or > bestIou) [best, bestIou] = [i, and / or];
  });
  return best;
})();

// ---------- renderer: we drive it ourselves (no Pixi ticker) ----------
const app = new Application();
// Perf (PLAN §2 rule 6): the canvas is only the cat's cell. Pixi redraws it only when the frame or
// mirroring changes; moving is a CSS transform the compositor handles, not a full-screen re-render.
const cellSize = () => ch.frameWidth * scale();
await app.init({
  width: cellSize(),
  height: cellSize(),
  backgroundAlpha: 0,
  resolution: devicePixelRatio,
  autoDensity: true,
  roundPixels: false, // we snap to physical pixels ourselves
  antialias: false,
  autoStart: false,
});
document.body.appendChild(app.canvas);
const sprite = new Sprite();
app.stage.addChild(sprite);

// ---------- cat state ----------
type Clip = ResolvedAnim & { textures: Texture[] };
let anim: Clip = clips.idle;
let frame = 0;
let frameT = 0; // ms into the current frame (time-driven clips)
let mode: "rest" | "turn" | "walk" = "rest";
let wait = rand(...REST_MS); // ms left in rest / turn
let cx = info.monitor.frame.w / 2; // feet x (cell centerX), logical px, float
let mirrored = false; // art faces right; mirrored = facing left
let target = cx;
let v = 0;
let vmax = 0;
let walked = 0; // ground distance since the walk started; drives the walk frames

const stride = () => WALK_PX_PER_FRAME * scale(); // logical px per walk frame
const minX = () => ch.centerX * scale();
const maxX = () => info.monitor.frame.w - (ch.frameWidth - ch.centerX) * scale();
const clampX = (x: number) => Math.min(maxX(), Math.max(minX(), x));

function setAnim(next: Clip) {
  if (next === anim) return;
  if (!anim.def.transitions.includes(next.def.id)) throw new Error(`no transition ${anim.def.id} -> ${next.def.id}`);
  anim = next;
  frame = 0;
  frameT = 0;
}

/** Time-driven playback; returns ms until the next frame change. */
function play(dt: number): number {
  frameT += dt;
  while (frameT >= anim.durations[frame]!) {
    frameT -= anim.durations[frame]!;
    frame = (frame + 1) % anim.frames.length;
  }
  return anim.durations[frame]! - frameT;
}

function startWalk() {
  mode = "walk";
  setAnim(clips.walk);
  walked = gaitFrame * stride(); // start on the frame closest to the idle pose
  v = 0;
  // Cruise speed = the clip's nominal fps times its stride, so the art plays at its authored pace.
  vmax = stride() * (1000 / clips.walk.durations[0]!) * rand(1 - SPEED_JITTER, 1 + SPEED_JITTER);
}

function stopWalk() {
  mode = "rest";
  v = 0;
  setAnim(clips.idle);
  wait = rand(...REST_MS);
}

/** Advances the simulation; returns ms until something next needs to change (0 = every display frame). */
function update(dt: number): number {
  if (mode === "walk") {
    const rem = Math.abs(target - cx);
    const accel = vmax / ACCEL_S;
    // ease-in (bounded acceleration) and ease-out (brake so we stop exactly on target)
    const s = Math.min(dt, 100) / 1000; // a suspended window must not teleport the cat
    v = Math.max(MIN_SPEED, Math.min(vmax, v + accel * s, Math.sqrt(2 * accel * rem)));
    const step = Math.min(rem, v * s);
    cx += Math.sign(target - cx) * step;
    walked += step;
    // Frame index tied to distance travelled, not time: no foot sliding at any speed.
    frame = Math.floor(walked / stride() + 1e-6) % anim.frames.length;
    if (rem - step < 0.01) stopWalk();
    return 0;
  }
  const nextFrame = play(dt);
  wait -= dt;
  if (wait > 0) return Math.min(nextFrame, wait);
  if (mode === "rest") {
    const lo = minX();
    const hi = maxX();
    if (hi - lo < MIN_WALK) return (wait = rand(...REST_MS));
    do target = rand(lo, hi);
    while (Math.abs(target - cx) < MIN_WALK);
    // Whole gait cycles only, so the walk ends on gaitFrame and hands over cleanly to idle.
    const cycle = stride() * clips.walk.frames.length;
    const dir = Math.sign(target - cx);
    let d = Math.max(1, Math.round(Math.abs(target - cx) / cycle)) * cycle;
    while (d > cycle && (cx + dir * d < lo || cx + dir * d > hi)) d -= cycle;
    target = cx + dir * d;
    if (target < cx !== mirrored) {
      mode = "turn"; // brief pause before turning around
      return (wait = rand(...TURN_PAUSE_MS));
    }
  } else {
    mirrored = !mirrored;
  }
  startWalk();
  return 0;
}

// ---------- output: draw + hit region, only on change ----------
let lastPos = "";
let lastArt = "";
function present() {
  const s = scale();
  const x = snap(cx - ch.centerX * s);
  const y = snap(info.groundY - ch.baselineY * s);
  const mask = anim.masks[frame]!;
  const art = `${anim.def.id}:${frame}|${s}|${mirrored}`;
  const pos = `${x},${y}`;
  if (art === lastArt && pos === lastPos) return;
  const artChanged = art !== lastArt;
  if (artChanged) {
    sprite.texture = anim.textures[frame]!;
    sprite.scale.set(mirrored ? -s : s, s);
    sprite.position.set(mirrored ? cellSize() : 0, 0);
    app.render();
  }
  if (pos !== lastPos) app.canvas.style.transform = `translate(${x}px, ${y}px)`;
  // The mask (~5 KB) is only sent when the frame changes; moves send the position alone.
  const maskChanged = lastArt.split("|")[0] !== art.split("|")[0];
  sendHitRegion({ x, y, scale: s, mirrored, maskW: mask.w, maskH: mask.h, ...(maskChanged ? { mask: mask.mask } : {}) });
  lastArt = art;
  lastPos = pos;
}

// ---------- loop: rAF while moving, a single timeout per needed change while still ----------
let last = performance.now();
let timer = 0;
let raf = 0;
function step() {
  timer = raf = 0;
  const now = performance.now();
  const dt = now - last;
  last = now;
  const next = update(dt);
  present();
  if (next <= 0) raf = requestAnimationFrame(step);
  else timer = window.setTimeout(step, next);
}

function wake() {
  clearTimeout(timer);
  cancelAnimationFrame(raf);
  step();
}

function applyInfo(next: OverlayInfo) {
  info = next;
  app.renderer.resize(cellSize(), cellSize(), devicePixelRatio);
  cx = clampX(cx);
  target = clampX(target);
  lastArt = lastPos = ""; // force a redraw and a fresh hit region
  wake();
}

if (inTauri) await listen<OverlayInfo>("overlay-changed", (e) => applyInfo(e.payload));
// The window itself may resize slightly after/before the event: keep the canvas matching it.
addEventListener("resize", () => applyInfo(inTauri ? info : fakeInfo()));

cx = clampX(cx);
target = cx;
step();
