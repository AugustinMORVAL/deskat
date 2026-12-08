// animations.json + sprites.json -> playable clips with textures (fully data-driven: a new entry in
// animations.json needs no code here).
import { Rectangle, Texture, type TextureSource } from "pixi.js";
import { maskBits, resolveAnim, type ResolvedAnim } from "../anim";
import type { AnimationsFile, SpritesFile, Transform } from "../types/assets";
import type { PlayClip } from "./player";

export interface Clip extends ResolvedAnim, PlayClip {
  textures: Texture[]; // `clip` transform already applied (trimmed frame)
  clipOffset: [number, number]; // art px the trimmed texture starts at inside the cell
  gaitFrames: number[]; // for gaits: the 2 frames whose silhouettes best match idle frame 0 (best first)
}

// Ground distance per frame of the distance-driven gaits, in art px. Calibration knobs: raise if the
// paws look like they slide backwards, lower if forwards (walk measured in M1).
// Generated rows (assets/, pipeline/), re-measured after the 2026-12 regeneration. The walk's planted paws
// are drawn nearly in place (1-2 px/frame), so walk uses the lifted front paw's reach: ~33 art px per
// 6-frame cycle. Run: front-paw reach between landings (~28 px) plus the drawn flight (frame 3).
// At fps 15 / 12 and 0.5 pt per art px (Retina): walk ~45 pt/s, run ~60 pt/s. Re-measure when a row is regenerated.
export const STRIDE: Record<string, number> = { walk: 6, run: 10 };

export function buildClips(file: AnimationsFile, sprites: SpritesFile, source: TextureSource): Map<string, Clip> {
  const lib = new Map<string, Clip>();
  for (const def of file.animations) {
    const r = resolveAnim(def, sprites);
    if (typeof r === "string") {
      console.error(r);
      continue;
    }
    const speed = def.transforms?.find((t): t is Extract<Transform, { type: "speed" }> => t.type === "speed")?.factor ?? 1;
    const cut = def.transforms?.find((t): t is Extract<Transform, { type: "clip" }> => t.type === "clip");
    const events: string[][] = r.frames.map(() => []);
    for (const e of def.events ?? []) events[e.frame]?.push(e.name);
    const trim = (f: { x: number; y: number; w: number; h: number }) => {
      const px = cut?.px ?? 0;
      const side = cut?.side;
      return new Rectangle(f.x + (side === "left" ? px : 0), f.y + (side === "top" ? px : 0), f.w - (side === "left" || side === "right" ? px : 0), f.h - (side === "top" || side === "bottom" ? px : 0));
    };
    lib.set(def.id, {
      ...r,
      id: def.id,
      durations: r.durations.map((d) => d / speed),
      loop: def.playback === "loop",
      events,
      textures: r.frames.map((f) => new Texture({ source, frame: trim(f) })),
      clipOffset: [cut?.side === "left" ? cut.px : 0, cut?.side === "top" ? cut.px : 0],
      gaitFrames: [0],
    });
  }
  // Gait frame matching: walks/runs start on the frame closest to the idle pose (mask IoU) and end on
  // either of the 2 closest, so idle <-> gait never snaps between unrelated poses.
  const idle = lib.get("idle");
  if (idle) {
    const ref = maskBits(idle.masks[0]!);
    for (const id of Object.keys(STRIDE)) {
      const c = lib.get(id);
      if (!c) continue;
      const iou = c.masks.map((m) => {
        const b = maskBits(m);
        let and = 0;
        let or = 0;
        for (let j = 0; j < b.length; j++) {
          and += ref[j]! & b[j]!;
          or += ref[j]! | b[j]!;
        }
        return and / or;
      });
      c.gaitFrames = iou.map((_, i) => i).sort((a, b) => iou[b]! - iou[a]!).slice(0, 2);
    }
  }
  return lib;
}

export const eventFrame = (c: Clip, name: string) => c.events.findIndex((e) => e.includes(name));
