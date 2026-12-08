// M3 interactions (PLAN §6): click, spam click, petting, drag by the scruff, cursor games, laser
// pointer, typing reactions. Turns input into brain interrupts (behaviors-m3.ts) with PRIORITY.
//
// Input paths: the overlay only gets DOM pointer events while the cursor is over an opaque cat pixel
// (Rust toggles click-through), so press/click/drag use pointer events on the cat canvas; hover,
// petting and the cursor games use the Rust "cursor" event (global, 60 Hz, every monitor) hit-tested
// here against the same frame mask Rust uses.
import { configure, play } from "../sound";
import { maskBits } from "../sprites";
import type { FrameSprite } from "../types/assets";
import type { CursorPos, InputActivity, MenuAction, Rect, Settings } from "../types/ipc";
import { BAT_REACH_ART, M3, TRACK_ART, m3, nearPaws } from "./behaviors-m3";
import { PRIORITY, type Brain, type Ctx } from "./brain";
import type { Cat } from "./cat";
import { ClickCounter, Pendulum, Strokes } from "./gestures";
import { host } from "./host";
import { LASER_MS, laser, placeDot, setLaser } from "./laser";
import { NEUTRAL } from "./needs";
import type { CatRenderer } from "./render";
import { onActivity } from "./typing";
import { world } from "./world";

const DRAG_PX = 4; // pointer travel (logical px) that turns a press into a drag
const SPAM_CLICKS = 4; // within ClickCounter's 2 s
const PET_START = 2; // reversals within PET_START_MS start petting...
const PET_START_MS = 1500;
const PET_KEEP_MS = 1800; // ...and it goes on while the last reversal is this recent
const PET_COOLDOWN_MS = 3000;
const BAT_SPEED = 150; // logical px/s: the cursor "passes" at least this fast
const BAT_COOLDOWN_MS = 5000;
const NOTICE_COOLDOWN_MS = 10_000; // a sitting cat starts head-tracking a nearby cursor at most this often
const BURST_COOLDOWN_MS = 30_000;
const PENDULUM_ART = 90; // scruff-to-body-centre length (art px)
const GRAB_EASE_MS = 90; // the scruff slides under the cursor instead of snapping to it
const TWIST: { amp: number; decayS: number; periodS: number } = { amp: 0.45, decayS: 0.18, periodS: 0.32 }; // righting twist when dropped

export interface InteractDeps {
  cat: Cat;
  brain: Brain;
  ctx: Ctx;
  renderer: CatRenderer;
  frame: () => Rect; // this overlay's global rect
  settings: () => Settings;
  wake: () => void;
  relocate: () => void; // after a drop: the cat may be over another monitor now
}

export function mountInteract({ cat, brain, ctx, renderer, frame, settings, wake, relocate }: InteractDeps) {
  const canvas = renderer.app.canvas;
  const clicks = new ClickCounter(2000);
  const strokes = new Strokes();
  const pend = new Pendulum();
  let petCooldown = 0;
  let batAt = -Infinity;
  let noticeAt = -Infinity;
  let burstAt = -Infinity;

  m3.settings = settings;
  m3.unit = () => cat.unit;
  m3.nudge = (k, d) => {
    if (ctx.needs !== NEUTRAL) ctx.needs[k] = Math.min(100, Math.max(0, ctx.needs[k] + d)); // ctx.needs is main's live object
  };
  m3.petting = () => strokes.count(performance.now(), PET_KEEP_MS) > 0;
  m3.petDone = () => {
    petCooldown = performance.now() + PET_COOLDOWN_MS;
    strokes.reset();
  };
  configure(settings().sound);
  host.on<Settings>("settings-changed", (s) => configure(s.sound));

  // ---------- hit test against the current frame's mask (same rule as Rust) ----------
  const bitsOf = new WeakMap<FrameSprite, Uint8Array>();
  const overCat = (x: number, y: number) => {
    const m = cat.player.clip.masks[cat.player.frame];
    if (!m) return false;
    let bits = bitsOf.get(m);
    if (!bits) bitsOf.set(m, (bits = maskBits(m)));
    let lx = Math.floor((x - renderer.cellX) / cat.unit);
    const ly = Math.floor((y - renderer.cellY) / cat.unit);
    if (cat.mirrored) lx = m.w - 1 - lx;
    return lx >= 0 && ly >= 0 && lx < m.w && ly < m.h && bits[ly * m.w + lx] === 1;
  };
  const interrupt = (b: (typeof M3)[keyof typeof M3], p: number) => {
    const ok = brain.interrupt(b, p);
    if (ok) wake();
    return ok;
  };

  // ---------- press: click, spam click, drag ----------
  let down: { x: number; y: number; id: number } | null = null;
  let drag: { tx: number; ty: number; offX: number; offY: number; px: number; vx: number } | null = null;
  let twist: { t: number; a0: number } | null = null;
  const global = (e: PointerEvent) => ({ x: e.clientX + frame().x, y: e.clientY + frame().y });

  canvas.addEventListener("pointerdown", (e) => {
    const g = global(e);
    if (e.button !== 0 || down || !overCat(g.x, g.y)) return;
    canvas.setPointerCapture(e.pointerId);
    host.setCapture("cat", true); // already on press: the window must stay interactive once the cursor leaves the cat
    down = { ...g, id: e.pointerId };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!down || e.pointerId !== down.id) return;
    const g = global(e);
    if (!drag && Math.hypot(g.x - down.x, g.y - down.y) > DRAG_PX) startDrag(g);
    if (drag) [drag.tx, drag.ty] = [g.x, g.y];
  });
  const release = (e: PointerEvent) => {
    if (!down || e.pointerId !== down.id) return;
    down = null;
    host.setCapture("cat", false);
    if (drag) drop();
    else click();
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("lostpointercapture", release);

  function click() {
    const n = clicks.click(performance.now());
    const cur = brain.current?.b;
    if (cur === M3.spam || cur === M3.dragged) return; // still sulking / falling: clicks only count
    if (n >= SPAM_CLICKS) {
      clicks.reset();
      interrupt(M3.spam, PRIORITY.USER);
    } else interrupt(M3.click, PRIORITY.USER);
  }

  function startDrag(g: { x: number; y: number }) {
    if (!interrupt(M3.dragged, PRIORITY.DRAG)) return;
    const top = cat.y - cat.player.clip.ch.baselineY * cat.unit; // the cell top, where the scruff hangs from
    cat.hold(true);
    m3.dragging = true;
    pend.theta = pend.omega = 0;
    twist = null;
    drag = { tx: g.x, ty: g.y, offX: cat.x - g.x, offY: top - g.y, px: cat.x, vx: 0 };
  }

  function drop() {
    m3.dragging = false;
    drag = null;
    relocate();
    cat.hold(false);
    cat.fall(); // gravity; lands on its feet on whatever world.platformUnder finds below
    twist = { t: 0, a0: Math.max(-TWIST.amp, Math.min(TWIST.amp, cat.tilt)) || (Math.random() < 0.5 ? -TWIST.amp : TWIST.amp) };
    wake();
  }

  /** Scruff pendulum: the top anchor follows the cursor, the body swings from the hand's acceleration. */
  function stepDrag(dt: number) {
    const d = drag!;
    const s = Math.min(dt, 50) / 1000;
    const k = Math.exp(-dt / GRAB_EASE_MS);
    d.offX *= k;
    d.offY *= k;
    let x = d.tx + d.offX;
    const f = frame();
    if (!settings().features.multiMonitor) x = Math.max(f.x, Math.min(f.x + f.w, x)); // stays on this screen
    if (s > 0.002) {
      const v = (x - d.px) / s;
      const vf = d.vx + (v - d.vx) * Math.min(1, s / 0.04); // smoothed hand velocity
      const ax = Math.max(-20_000, Math.min(20_000, (vf - d.vx) / s));
      d.vx = vf;
      pend.step(s, ax / (PENDULUM_ART * cat.unit));
    }
    d.px = x;
    cat.tilt = -pend.theta; // body to the right of the hand = counter-clockwise on screen
    const top = d.ty + d.offY;
    cat.x = x;
    cat.y = Math.min(top + cat.player.clip.ch.baselineY * cat.unit, world.monitorAt(x, top).groundY); // never below the floor
  }

  // ---------- cursor: petting, cursor games, laser dot ----------
  let prev: { x: number; y: number; t: number } | null = null;
  host.on<CursorPos>("cursor", (p) => {
    const t = performance.now();
    placeDot(p.x, p.y, frame());
    const speed = prev ? (Math.hypot(p.x - prev.x, p.y - prev.y) / Math.max(1, t - prev.t)) * 1000 : 0;
    prev = { x: p.x, y: p.y, t };
    if (down || drag || world.paused) return;
    const cur = brain.current;
    if (overCat(p.x, p.y)) {
      strokes.feed(p.x, p.y, t);
      if (cur?.b !== M3.pet && t > petCooldown && cat.grounded && strokes.count(t, PET_START_MS) >= PET_START) interrupt(M3.pet, PRIORITY.USER);
      return;
    }
    strokes.leave();
    // Cursor games only for an idle, awake cat doing its own thing.
    if (!settings().features.cursorGames || laser.on || (cur && cur.priority > PRIORITY.AUTO)) return;
    if (cur && (cur.b === M3.bat || cur.b === M3.track) || !cat.grounded || cat.activity() === "sleep") return;
    if (cat.pose !== "sit" && cat.pose !== "idle") return;
    if (speed > BAT_SPEED && t > batAt + BAT_COOLDOWN_MS && nearPaws(cat, BAT_REACH_ART)) {
      batAt = t;
      interrupt(M3.bat, PRIORITY.AUTO);
    } else if (cat.pose === "sit" && t > noticeAt + NOTICE_COOLDOWN_MS && Math.hypot(p.x - cat.x, p.y - cat.y) < TRACK_ART * cat.unit) {
      noticeAt = t;
      interrupt(M3.track, PRIORITY.AUTO);
    }
  });
  cat.listeners.push((ev) => {
    // A swat that connects: a little play satisfied, sometimes a happy chirp.
    if (ev !== "swat_hit" || (cat.pose !== "bat_cursor" && brain.current?.b !== M3.bat) || !nearPaws(cat, BAT_REACH_ART)) return; // core: the bat swats with sit_swat
    m3.nudge("playfulness", -2);
    if (Math.random() < 0.15) play("chirp");
  });

  // ---------- laser pointer (menu toggle) ----------
  const toggleLaser = (on: boolean, tired = false) => {
    setLaser(on, performance.now());
    host.setMenuState(on, world.paused); // world.paused: main.ts mirrors Rust's pause
    if (on) {
      if (world.cursor) placeDot(world.cursor.x, world.cursor.y, frame());
      interrupt(M3.laser, PRIORITY.USER);
    } else if (tired) interrupt(M3.laserTired, PRIORITY.USER);
    wake();
  };
  host.on<MenuAction>("menu", (a) => {
    if (a === "laser" && !world.paused) toggleLaser(!laser.on);
  });

  // ---------- typing reactions (counts only; see typing.ts) ----------
  host.on<InputActivity>("input-activity", (a) => {
    if (!onActivity(a) || !settings().features.typingReactions || world.paused) return;
    const t = performance.now();
    const cur = brain.current;
    if (t < burstAt + BURST_COOLDOWN_MS || (cur && cur.priority > PRIORITY.AUTO) || !cat.grounded) return;
    if (cat.activity() === "sleep" && Math.random() > 0.35) return; // usually sleeps through it
    burstAt = t;
    interrupt(M3.startle, PRIORITY.AUTO);
  });

  return {
    /** Per display frame (main's loop): drag, fall twist, stalk wiggle, laser upkeep. Returns ms until needed again. */
    update(dt: number): number {
      const now = performance.now();
      if (laser.on && now - laser.since > LASER_MS) toggleLaser(false, true);
      else if (laser.on && !drag && (!brain.current || brain.current.priority === PRIORITY.AUTO)) interrupt(M3.laser, PRIORITY.USER); // nonstop
      if (drag) {
        stepDrag(dt);
        return 0;
      }
      if (twist) {
        twist.t += Math.min(dt, 50) / 1000;
        const { t, a0 } = twist;
        cat.tilt = a0 * Math.exp(-t / TWIST.decayS) * Math.cos((2 * Math.PI * t) / TWIST.periodS);
        if (cat.grounded || t > 2) [twist, cat.tilt] = [null, 0];
        return 0;
      }
      if (m3.wiggleUntil > now) {
        cat.tilt = 0.035 * Math.sin((now / 1000) * 2 * Math.PI * 5); // rear wiggle before the pounce
        return 0;
      }
      cat.tilt = 0;
      return Infinity;
    },
  };
}
