// Overlay entry: one transparent window over the primary monitor. Ticks the cat (pet.ts) every
// display frame, draws it on a small 2D canvas moved with a CSS transform, and tells Rust where its
// opaque pixels are (click-through everywhere else).
import type { SpritesFile } from "../types/assets";
import type { CursorPos, MenuAction, MonitorInfo, Settings } from "../types/ipc";
import { host, inTauri } from "./host";
import { Pet, type Particle, type Row } from "./pet";

const ZOOM: Record<Settings["size"], number> = { small: 1, medium: 1.5, large: 2 }; // physical px per art px
const MARGIN = 80; // art px of canvas above the cell, for hearts and z's
const HIT_NEAR_PX = 300; // cursor this close: hit region follows every frame, else at most every HIT_FAR_MS
const HIT_FAR_MS = 200;

const info = await host.overlayInfo();
let mon: MonitorInfo = info.monitor;
let settings = withDefaults(await host.loadSettings());

const GEN = `${import.meta.env.BASE_URL}generated/`; // no Pixi in the overlay: plain fetch + Image
const sprites = (await (await fetch(`${GEN}sprites.json`)).json()) as SpritesFile;
const ch = Object.values(sprites.characters)[0]!;
const image = async (src: string) => {
  const img = new Image();
  img.src = GEN + src;
  await img.decode();
  return img;
};
const atlas = await image(ch.image);
const fx = { heart: await image(sprites.effects.heart!.image), exclaim: await image(sprites.effects.exclaim!.image) };
const frameOf = ([row, i]: [Row, number]) => ch.rows[row]!.frames[i]!;

// ---------- the cat ----------
let cursor: { x: number; y: number } | null = null;
const particles: { p: Particle; text: string; x: number; y: number; vx: number; vy: number; age: number }[] = [];
const pet: Pet = new Pet(
  {
    bounds: () => {
      const half = ch.frameWidth * 0.35 * pet.unit;
      return [mon.frame.x + half, mon.frame.x + mon.frame.w - half];
    },
    ground: () => mon.groundY,
    cursor: () => cursor,
    now: () => performance.now() / 1000,
    // art px relative to the feet, unmirrored (manager-v1's emit)
    emit: (p) => particles.push({ p, text: p === "zzz" ? (Math.random() < 0.5 ? "z" : "Z") : "♪", x: pet.facing * ch.frameWidth * 0.18 + rand(-6, 6), y: -ch.frameHeight * 0.78, vx: rand(-8, 8), vy: -rand(18, 30), age: 0 }),
  },
  (key) => {
    const b = frameOf(key).bbox ?? [ch.centerX, ch.baselineY, ch.centerX, ch.baselineY];
    return [b[0] - ch.centerX, b[1] - ch.baselineY, b[2] - ch.centerX, b[3] - ch.baselineY];
  },
);
const apply = (s: Settings) => {
  settings = s;
  pet.unit = ZOOM[s.size] / mon.scaleFactor;
  pet.chase = s.chase;
  resize();
};

// ---------- drawing ----------
const canvas = document.createElement("canvas");
document.body.appendChild(canvas);
const ctx = canvas.getContext("2d")!;
let drawn = "";
function resize() {
  const u = pet.unit;
  canvas.style.width = `${ch.frameWidth * u}px`;
  canvas.style.height = `${(ch.frameHeight + MARGIN) * u}px`;
  canvas.width = Math.round(ch.frameWidth * u * devicePixelRatio);
  canvas.height = Math.round((ch.frameHeight + MARGIN) * u * devicePixelRatio);
  drawn = "";
}
const snap = (v: number) => Math.round(v * devicePixelRatio) / devicePixelRatio;

function draw() {
  const u = pet.unit;
  const [row, i] = pet.frame;
  const mirrored = pet.facing < 0;
  const key = `${row}:${i}:${mirrored}`;
  const left = snap(pet.x - ch.centerX * u);
  const top = snap(pet.y - (ch.baselineY + MARGIN) * u);
  canvas.style.transform = `translate(${left - mon.frame.x}px, ${top - mon.frame.y}px)`;
  if (key === drawn && !particles.length) return;
  drawn = particles.length ? "" : key;
  const z = u * devicePixelRatio; // device px per art px
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = !Number.isInteger(z);
  const f = frameOf(pet.frame);
  ctx.save();
  if (mirrored) ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
  ctx.drawImage(atlas, f.x, f.y, f.w, f.h, 0, MARGIN * z, f.w * z, f.h * z);
  ctx.restore();
  for (const q of particles) {
    ctx.globalAlpha = Math.max(0, 1 - q.age / 1.8);
    const cx = (ch.centerX + q.x) * z;
    const cy = (MARGIN + ch.baselineY + q.y) * z;
    if (q.p === "heart" || q.p === "exclaim") {
      const img = fx[q.p];
      ctx.drawImage(img, 0, 0, img.width, img.height, cx - (img.width * z) / 2, cy - img.height * z, img.width * z, img.height * z);
    } else {
      ctx.font = `bold ${Math.round(18 * z)}px Helvetica`;
      ctx.fillStyle = q.p === "zzz" ? "rgb(120,150,230)" : "rgb(160,110,220)";
      ctx.textAlign = "center";
      ctx.fillText(q.text, cx, cy);
    }
  }
  ctx.globalAlpha = 1;
}

// ---------- click-through: the cat's opaque pixels ----------
let hitKey = "";
let hitMask: unknown = null;
let hitAt = -Infinity;
function syncHit(now: number) {
  const u = pet.unit;
  const f = frameOf(pet.frame);
  const x = snap(pet.x - ch.centerX * u);
  const y = snap(pet.y - ch.baselineY * u);
  const key = `${x},${y},${u},${pet.facing}`;
  if (key === hitKey && f === hitMask) return;
  const near = !!cursor && Math.abs(cursor.x - pet.x) < HIT_NEAR_PX && Math.abs(cursor.y - pet.y) < HIT_NEAR_PX;
  if (f === hitMask && !near && now - hitAt < HIT_FAR_MS) return;
  host.setHitRegions([{ id: "cat", x, y, scale: u, mirrored: pet.facing < 0, maskW: f.w, maskH: f.h, ...(f !== hitMask ? { mask: f.mask } : {}) }]);
  [hitKey, hitMask, hitAt] = [key, f, now];
}

// ---------- input ----------
host.on<CursorPos>("cursor", (p) => (cursor = p));
const globalPos = (e: PointerEvent) => ({ x: e.clientX + mon.frame.x, y: e.clientY + mon.frame.y });
let press: { x: number; y: number } | null = null;
addEventListener("pointerdown", (e) => {
  const g = globalPos(e);
  if (e.button !== 0 || !pet.over(g)) return;
  press = g;
  host.setCapture(true); // stay interactive once the cursor leaves the cat
});
addEventListener("pointermove", (e) => {
  const g = (cursor = globalPos(e));
  if (press && !pet.held && Math.abs(g.x - press.x) + Math.abs(g.y - press.y) > 6) pet.grab();
});
addEventListener("pointerup", (e) => {
  if (e.button !== 0 || !press) return;
  press = null;
  host.setCapture(false);
  if (pet.held) pet.drop();
  else pet.click();
});

host.on<MenuAction>("menu", (a) => {
  if (a === "come") pet.comeHere();
  else if (a === "nap") pet.forceNap();
  else if (a === "wake") pet.wake();
});
host.on<Settings>("settings-changed", (s) => apply(withDefaults(s)));
host.on<MonitorInfo[]>("monitors-changed", (ms) => {
  mon = ms.find((m) => m.id === mon.id) ?? mon;
  apply(settings);
});

// ---------- loop ----------
apply(settings);
const [lo, hi] = [mon.frame.x + mon.frame.w * 0.2, mon.frame.x + mon.frame.w * 0.8];
pet.x = rand(lo, hi);
pet.y = mon.workArea.y + ch.baselineY * pet.unit; // drops in from the top
let last = performance.now();
// ponytail: every display frame, even asleep (as manager-v1's 16 ms timer); throttle the sleep if CPU shows up.
const loop = (now: number) => {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  pet.tick(dt);
  for (const q of particles) {
    q.age += dt;
    q.x += q.vx * dt;
    q.y += q.vy * dt;
  }
  while (particles.length && particles[0]!.age >= 1.8) particles.shift();
  draw();
  if (inTauri) syncHit(now);
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

function withDefaults(s: Partial<Settings> | null): Settings {
  return { size: s?.size && s.size in ZOOM ? s.size : "small", chase: s?.chase ?? true };
}
function rand(a: number, b: number) {
  return a + Math.random() * (b - a);
}
