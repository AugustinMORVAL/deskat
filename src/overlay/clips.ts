// animations.json + sprites.json -> playable clips with textures (fully data-driven: a new entry in
// animations.json needs no code here).
import { Rectangle, Texture, type TextureSource } from "pixi.js";
import { maskBits, resolveAnim, type ResolvedAnim } from "../sprites";
import type { AnimationsFile, SpritesFile, Transform } from "../types/assets";
import type { PlayClip } from "./player";

export interface Clip extends ResolvedAnim, PlayClip {
  textures: Texture[]; // `clip` transform already applied (trimmed frame)
  clipOffset: [number, number]; // art px the trimmed texture starts at inside the cell
  gaitFrame: number; // for gaits: the frame whose silhouette best matches idle frame 0
}

// Ground distance per frame of the distance-driven gaits, in art px. Calibration knobs: raise if the
// paws look like they slide backwards, lower if forwards (walk measured in M1).
export const STRIDE: Record<string, number> = { walk: 5, run: 14, zoomies: 16 };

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
      gaitFrame: 0,
    });
  }
  // Gait frame matching: walks/runs start and end on the frame closest to the idle pose (mask IoU),
  // so idle <-> gait never snaps between unrelated poses.
  const idle = lib.get("idle");
  if (idle) {
    const ref = maskBits(idle.masks[0]!);
    for (const id of Object.keys(STRIDE)) {
      const c = lib.get(id);
      if (!c) continue;
      let bestIou = -1;
      c.masks.forEach((m, i) => {
        const b = maskBits(m);
        let and = 0;
        let or = 0;
        for (let j = 0; j < b.length; j++) {
          and += ref[j]! & b[j]!;
          or += ref[j]! | b[j]!;
        }
        if (and / or > bestIou) [c.gaitFrame, bestIou] = [i, and / or];
      });
    }
  }
  return lib;
}

export const eventFrame = (c: Clip, name: string) => c.events.findIndex((e) => e.includes(name));
