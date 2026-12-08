// Sprite helpers shared by the overlay (src/overlay) and the dev viewer (src/viewer).
import { Assets, Rectangle, Texture, type TextureSource } from "pixi.js";
import { maskBits } from "./anim";
import type { FrameSprite, SpritesFile } from "./types/assets";

export { maskBits, resolveAnim, type ResolvedAnim } from "./anim"; // pure parts (no Pixi): src/anim.ts

export const GEN = `${import.meta.env.BASE_URL}generated/`;

export const loadSprites = async () => (await (await fetch(`${GEN}sprites.json`)).json()) as SpritesFile;

export async function loadSource(image: string): Promise<TextureSource> {
  const tex = await Assets.load<Texture>({ src: GEN + image, data: { scaleMode: "nearest" } });
  return tex.source;
}

export const frameTexture = (source: TextureSource, f: FrameSprite) =>
  new Texture({ source, frame: new Rectangle(f.x, f.y, f.w, f.h) });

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
