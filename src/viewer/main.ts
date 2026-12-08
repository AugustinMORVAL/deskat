// M0 animation viewer: every AnimationDef from animations.json playing from the generated atlas,
// plus a strip of the objects and effects. Transforms are listed only (renderer work, M2).
import { Application, Container, Graphics, Sprite, Text, type Texture } from "pixi.js";
import animationsJson from "../data/animations.json";
import { frameTexture, loadSource, loadSprites, maskTexture, resolveAnim } from "../sprites";
import type { AnimationDef, AnimationsFile, FrameSprite, SheetSprites } from "../types/assets";
const ONE_SHOT_HOLD_MS = 1000;
const SHEET_FPS = 4;
const GAP = 12;
const EVENT_FLASH_MS = 700;

interface Cell {
  root: Container; // laid out in screen px
  body: Container; // scaled by the integer scale
  art: Container; // flipped when mirrored
  sprite: Sprite;
  maskSprite: Sprite;
  guides: Graphics;
  border: Graphics;
  label: Text;
  eventText: Text;
  w: number;
  h: number;
  title: string;
  textures: Texture[];
  masks: FrameSprite[];
  durations: number[];
  oneShot: boolean;
  events: Map<number, string>;
  idx: number;
  t: number;
  eventAge: number;
}

const opts = { scale: 1, guides: true, border: true, mirror: false, mask: false, events: true };

const anims = animationsJson as AnimationsFile;
const sprites = await loadSprites();

const app = new Application();
await app.init({ background: 0x2b2d31, resolution: devicePixelRatio, autoDensity: true, roundPixels: true });
document.body.appendChild(app.canvas);

function makeCell(w: number, h: number, title: string, textures: Texture[], masks: FrameSprite[], durations: number[], oneShot: boolean, events: Map<number, string>, guide?: { centerX: number; baselineY: number }): Cell {
  const root = new Container();
  const body = new Container();
  const art = new Container();
  const sprite = new Sprite(textures[0]);
  const maskSprite = new Sprite();
  art.addChild(sprite, maskSprite);
  const border = new Graphics().rect(0, 0, w, h).stroke({ color: 0x5865f2, pixelLine: true });
  const guides = new Graphics();
  if (guide) {
    guides.rect(0, guide.baselineY, w, 1).fill({ color: 0x00ff88, alpha: 0.5 });
    guides.rect(guide.centerX, 0, 1, h).fill({ color: 0xffcc00, alpha: 0.5 });
  }
  body.addChild(art, guides, border);
  const label = new Text({ style: { fontFamily: "monospace", fontSize: 11, fill: 0xdddddd, wordWrap: true } });
  const eventText = new Text({ style: { fontFamily: "monospace", fontSize: 13, fontWeight: "bold", fill: 0xff5555 } });
  eventText.position.set(4, 2);
  eventText.alpha = 0;
  root.addChild(body, label, eventText);
  const cell: Cell = { root, body, art, sprite, maskSprite, guides, border, label, eventText, w, h, title, textures, masks, durations, oneShot, events, idx: 0, t: 0, eventAge: Infinity };
  setFrame(cell, 0);
  return cell;
}

function setFrame(c: Cell, i: number) {
  c.idx = i;
  c.sprite.texture = c.textures[i]!;
  if (opts.mask) c.maskSprite.texture = maskTexture(c.masks[i]!);
  const ev = c.events.get(i);
  if (ev) {
    c.eventText.text = ev;
    c.eventAge = 0;
  }
  c.label.text = `${c.title}\nframe ${i}/${c.textures.length - 1}`;
}

function step(c: Cell, dt: number) {
  c.eventAge += dt;
  c.eventText.alpha = Math.max(0, 1 - c.eventAge / EVENT_FLASH_MS);
  c.t += dt;
  const n = c.textures.length;
  for (;;) {
    const hold = c.oneShot && c.idx === n - 1 ? ONE_SHOT_HOLD_MS : 0;
    const dur = Math.max(1, c.durations[c.idx]! + hold);
    if (c.t < dur) return;
    c.t -= dur;
    setFrame(c, (c.idx + 1) % n);
  }
}

function animCell(def: AnimationDef): Cell | string {
  const r = resolveAnim(def, sprites);
  if (typeof r === "string") return r;
  const { ch, frames, masks, durations } = r;

  const notes = [`${def.id}  ${def.playback}${def.mirrorable ? "" : "  no-mirror"}  ${def.anchor}`];
  if (def.frames !== frames.length) notes.push(`! frames=${def.frames} but source resolves ${frames.length}`);
  if (def.effects?.length) notes.push(`fx: ${def.effects.map((e) => `${e.id}/${e.layer}/${e.spawn}`).join(" ")}`);
  if (def.transforms?.length) notes.push(`tf: ${def.transforms.map((t) => t.type).join(" ")}`);
  const events = new Map((def.events ?? []).map((e) => [e.frame, e.name]));
  return makeCell(ch.frameWidth, ch.frameHeight, notes.join("\n"), frames.map((f) => frameTexture(sourcesByImage.get(ch.image)!, f)), masks, durations, def.playback === "one_shot", events, ch);
}

function sheetCell(kind: string, id: string, sheet: SheetSprites): Cell {
  const source = sourcesByImage.get(sheet.image)!;
  return makeCell(sheet.frameWidth, sheet.frameHeight, `${kind} ${id}`, sheet.frames.map((f) => frameTexture(source, f)), sheet.frames, sheet.frames.map(() => 1000 / SHEET_FPS), false, new Map());
}

// Load every image referenced by sprites.json once.
const images = new Set([
  ...Object.values(sprites.characters).map((c) => c.image),
  ...[...Object.values(sprites.objects), ...Object.values(sprites.effects)].map((s) => s.image),
]);
const sourcesByImage = new Map(await Promise.all([...images].map(async (img) => [img, await loadSource(img)] as const)));

const errors: string[] = [];
const animCells: Cell[] = [];
for (const def of anims.animations) {
  const c = animCell(def);
  if (typeof c === "string") errors.push(c);
  else animCells.push(c);
}
const stripCells = [
  ...Object.entries(sprites.objects).map(([id, s]) => sheetCell("object", id, s)),
  ...Object.entries(sprites.effects).map(([id, s]) => sheetCell("effect", id, s)),
];
const header = new Text({ style: { fontFamily: "monospace", fontSize: 12, fill: 0xff7777, wordWrap: true } });
const stripTitle = new Text({ text: "objects & effects", style: { fontFamily: "monospace", fontSize: 12, fill: 0xaaaaaa } });
header.text = errors.join("\n");
app.stage.addChild(header, ...animCells.map((c) => c.root), stripTitle, ...stripCells.map((c) => c.root));

function applyOpts() {
  for (const c of [...animCells, ...stripCells]) {
    c.body.scale.set(opts.scale);
    c.art.scale.x = opts.mirror ? -1 : 1;
    c.art.x = opts.mirror ? c.w : 0;
    c.guides.visible = opts.guides;
    c.border.visible = opts.border;
    c.maskSprite.visible = opts.mask;
    c.eventText.visible = opts.events;
    setFrame(c, c.idx); // refresh the mask texture
  }
  layout();
}

// Flow layout: cells wrap at the window width; the page scrolls vertically.
function layout() {
  const width = document.documentElement.clientWidth;
  let y = GAP;
  header.style.wordWrapWidth = width - 2 * GAP;
  header.position.set(GAP, y);
  if (header.text) y += header.height + GAP;
  const flow = (cells: Cell[]) => {
    let x = GAP;
    let rowH = 0;
    for (const c of cells) {
      const cw = Math.max(c.w * opts.scale, 120);
      if (x > GAP && x + cw > width) {
        x = GAP;
        y += rowH + GAP;
        rowH = 0;
      }
      c.label.style.wordWrapWidth = cw;
      c.label.position.set(0, c.h * opts.scale + 4);
      c.root.position.set(x, y);
      rowH = Math.max(rowH, c.h * opts.scale + 4 + c.label.height);
      x += cw + GAP;
    }
    y += rowH + GAP;
  };
  flow(animCells);
  stripTitle.position.set(GAP, y);
  y += stripTitle.height + GAP;
  flow(stripCells);
  app.renderer.resize(width, y);
}

app.ticker.add((tk) => {
  for (const c of animCells) step(c, tk.deltaMS);
  for (const c of stripCells) step(c, tk.deltaMS);
});

for (const el of document.querySelectorAll<HTMLInputElement>("#bar input")) {
  el.addEventListener("change", () => {
    if (el.name === "scale") opts.scale = Number(el.value);
    else opts[el.id as "guides" | "border" | "mirror" | "mask" | "events"] = el.checked;
    applyOpts();
  });
}
addEventListener("resize", layout);
applyOpts();
