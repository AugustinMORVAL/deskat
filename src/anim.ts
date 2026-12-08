// Pure animation helpers (no Pixi, no DOM): usable from node scripts (scripts/newmove.check.ts).
import type { AnimationDef, CharacterSprites, FrameSprite, SpritesFile } from "./types/assets";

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
