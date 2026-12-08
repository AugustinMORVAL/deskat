// Sprite helpers shared by the overlay (src/overlay) and the dev viewer (src/viewer).
import { Assets, Rectangle, Texture, type TextureSource } from "pixi.js";
import type { AnimationDef, CharacterSprites, FrameSprite, SpritesFile } from "./types/assets";

export const GEN = `${import.meta.env.BASE_URL}generated/`;

export const loadSprites = async () => (await (await fetch(`${GEN}sprites.json`)).json()) as SpritesFile;

export async function loadSource(image: string): Promise<TextureSource> {
  const tex = await Assets.load<Texture>({ src: GEN + image, data: { scaleMode: "nearest" } });
  return tex.source;
}

export const frameTexture = (source: TextureSource, f: FrameSprite) =>
  new Texture({ source, frame: new Rectangle(f.x, f.y, f.w, f.h) });

/** An AnimationDef resolved against sprites.json: art and mask frames in playback order, ms per frame. */
export interface ResolvedAnim {
  def: AnimationDef;
  ch: CharacterSprites;
  frames: FrameSprite[];
  masks: FrameSprite[];
  durations: number[];
}

/** Applies `source` (row, frames subset, reverse) and fps/durations; the mask row follows the same mapping. */
export function resolveAnim(def: AnimationDef, sprites: SpritesFile): ResolvedAnim | string {
  const [charId = "", rowId = ""] = def.source.row.split("/");
  const ch = sprites.characters[charId];
  const row = ch?.rows[rowId];
  const maskRow = ch?.rows[def.mask.split("/")[1] ?? ""];
  if (!ch || !row || !maskRow) return `${def.id}: unknown row ${def.source.row} or mask ${def.mask}`;
  let order = def.source.frames ?? row.frames.map((_, i) => i);
  if (def.source.reverse) order = [...order].reverse();
  if (order.some((i) => !row.frames[i] || !maskRow.frames[i])) return `${def.id}: frame index out of range in ${def.source.row}`;
  return {
    def,
    ch,
    frames: order.map((i) => row.frames[i]!),
    masks: order.map((i) => maskRow.frames[i]!),
    durations: def.durations ?? order.map(() => 1000 / (def.fps ?? row.fps)),
  };
}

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
