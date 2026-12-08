import { Texture } from "pixi.js";
import type { FrameSprite } from "./types/assets";

/** Hit-test bits of a frame, one per pixel (row-major over w*h), decoded exactly as documented in types/assets.ts. */
export function maskBits(f: FrameSprite): Uint8Array {
  const bytes = Uint8Array.from(atob(f.mask), (c) => c.charCodeAt(0));
  const bits = new Uint8Array(f.w * f.h);
  for (let i = 0; i < bits.length; i++) bits[i] = (bytes[i >> 3]! >> (7 - (i & 7))) & 1;
  return bits;
}

const cache = new WeakMap<FrameSprite, Texture>();

/** Opaque mask bits painted in a translucent tint, as a nearest-sampled texture the size of the cell. */
export function maskTexture(f: FrameSprite): Texture {
  let tex = cache.get(f);
  if (tex) return tex;
  const canvas = document.createElement("canvas");
  canvas.width = f.w;
  canvas.height = f.h;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(f.w, f.h);
  maskBits(f).forEach((bit, i) => {
    if (bit) img.data.set([255, 0, 255, 150], i * 4);
  });
  ctx.putImageData(img, 0, 0);
  tex = Texture.from(canvas);
  tex.source.scaleMode = "nearest";
  cache.set(f, tex);
  return tex;
}
