// Secondary overlays (non-primary monitors) run no simulation: they draw the DrawList the primary
// sends (event "draw") on a 2D canvas covering their monitor. Redraws only on a new list.
import { GEN, loadSprites } from "../sprites";
import type { DrawItem, DrawList, OverlayInfo } from "../types/ipc";
import { host } from "./host";

export async function runSecondary(info: OverlayInfo) {
  let mon = info.monitor;
  const sprites = await loadSprites();
  const path = (it: DrawItem) =>
    it.sheet === "character" ? sprites.characters[it.key]?.image : (it.sheet === "object" ? sprites.objects : sprites.effects)[it.key]?.image;
  const images = new Map<string, HTMLImageElement>();
  const image = (src: string) => {
    let img = images.get(src);
    if (!img) {
      img = new Image();
      img.src = GEN + src;
      img.onload = () => draw(lastList); // first use of a sheet: draw again once it's decoded
      images.set(src, img);
    }
    return img;
  };

  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;
  const resize = () => {
    canvas.width = Math.round(innerWidth * devicePixelRatio);
    canvas.height = Math.round(innerHeight * devicePixelRatio);
    canvas.style.width = `${innerWidth}px`;
    canvas.style.height = `${innerHeight}px`;
    draw(lastList);
  };

  let lastList: DrawItem[] = [];
  let dirty: [number, number, number, number][] = []; // device-px rects drawn last time
  function draw(items: DrawItem[]) {
    lastList = items;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const [x, y, w, h] of dirty) ctx.clearRect(x, y, w, h);
    dirty = [];
    ctx.imageSmoothingEnabled = false;
    const k = devicePixelRatio;
    for (const it of items) {
      const src = path(it);
      if (!src) continue;
      const img = image(src);
      if (!img.complete) continue;
      const w = it.frame.w * it.scale;
      const h = it.frame.h * it.scale;
      const cx = it.x - mon.frame.x + w / 2;
      const cy = it.y - mon.frame.y + h / 2;
      ctx.setTransform(k, 0, 0, k, Math.round(cx * k), Math.round(cy * k));
      if (it.rotation) ctx.rotate(it.rotation);
      if (it.mirrored) ctx.scale(-1, 1);
      ctx.globalAlpha = it.alpha ?? 1;
      ctx.drawImage(img, it.frame.x, it.frame.y, it.frame.w, it.frame.h, -w / 2, -h / 2, w, h);
      const r = Math.hypot(w, h) / 2 + 2; // covers any rotation
      dirty.push([(cx - r) * k, (cy - r) * k, 2 * r * k, 2 * r * k]);
    }
    ctx.globalAlpha = 1;
  }

  host.on<DrawList>("draw", (l) => draw(l.items));
  host.on<OverlayInfo["monitors"]>("monitors-changed", (ms) => {
    const me = ms.find((m) => m.id === mon.id);
    if (!me || me.primary) location.reload(); // our monitor became primary (or vanished): start over
    else mon = me;
  });
  addEventListener("resize", resize);
  resize();
}
