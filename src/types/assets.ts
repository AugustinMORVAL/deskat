// Shared contract between scripts/build-assets.ts (producer), src/data/animations.json (author)
// and the runtime (consumer). Change it only together with all three.

export type Anchor = "feet" | "top" | "center" | "bottom_edge";

// ---------- src/data/animations.json (hand-authored) ----------

export interface AnimationsFile {
  version: 1;
  character: string; // "iris"
  animations: AnimationDef[];
}

export interface AnimationDef {
  id: string;
  // Art always comes from an asset row. `frames` = subset/order of the row's frame indices
  // (omit = all frames in order); `reverse` reverses after subsetting.
  source: { row: string /* "iris/<rowId>" */; frames?: number[]; reverse?: boolean };
  frames: number; // resolved frame count, must equal the length after applying `source`
  fps?: number; // either fps or durations
  durations?: number[]; // ms per resolved frame, length === frames
  // Loops only, re-rolled every cycle: frames from..to play with probability p (else skipped), their
  // durations scaled by a random factor in `scale`. Idle: random hold, blink 80%, look-away 40%.
  vary?: { from: number; to: number; p?: number; scale?: [number, number] }[];
  playback: "loop" | "one_shot";
  mirrorable: boolean;
  anchor: Anchor;
  events?: { frame: number; name: string }[]; // frame = resolved frame index
  transitions: string[]; // animation ids reachable directly from this one
  effects?: EffectAttach[];
  transforms?: Transform[]; // code-side polish applied by the renderer
  mask: string; // "iris/<rowId>": masks file key; frame mapping follows `source`
  // Idle variety: the "variety" behavior plays it now and then (a new move with no code). It must be
  // reachable from "sit" through `transitions` (add it to sit's list); build-assets warns otherwise.
  variety?: boolean;
}

export interface EffectAttach {
  kind: "effect" | "object";
  id: string; // effects: heart|exclaim|dust ; objects: yarn|box_back|box_front|bowl|sock|pen|mug
  layer: "back" | "front"; // drawn behind or in front of the cat
  offset: [number, number]; // art px, relative to the cell's (centerX, baselineY)
  spawn: "static" | "burst" | "continuous";
  atFrame?: number; // burst trigger frame
  ratePerSec?: number; // continuous
}

export type Transform =
  | { type: "bob"; amplitudePx: number; periodMs: number }
  | { type: "breathe"; scaleY: number; periodMs: number } // anchored at the feet
  | { type: "squash"; scaleX: number; scaleY: number; durationMs: number; atFrame?: number }
  | { type: "wobble"; angleDeg: number; periodMs: number; durationMs: number } // e.g. dizzy after tail_chase
  | { type: "swing"; angleDeg: number; periodMs: number } // pendulum about the top anchor (hang)
  | { type: "offset"; x: number; y: number }
  | { type: "rotate"; angleDeg: number }
  | { type: "clip"; side: "left" | "right" | "top" | "bottom"; px: number }
  | { type: "speed"; factor: number };

// ---------- public/generated/sprites.json (produced by scripts/build-assets.ts) ----------

export interface SpritesFile {
  version: 1;
  characters: Record<string, CharacterSprites>;
  objects: Record<string, SheetSprites>; // yarn, box_back, box_front, bowl, sock, pen, mug
  effects: Record<string, SheetSprites>; // heart, exclaim, dust
}

export interface CharacterSprites {
  image: string; // path relative to public/generated/, e.g. "iris_atlas.png"
  frameWidth: number;
  frameHeight: number;
  baselineY: number;
  centerX: number;
  rows: Record<string, RowSprites>; // key = rowId (e.g. "idle")
}

export interface RowSprites {
  anchor: Anchor;
  fps: number; // from the asset manifest (informational, animations.json wins)
  loop: boolean; // idem
  frames: FrameSprite[];
}

export interface SheetSprites {
  image: string; // relative to public/generated/
  frameWidth: number;
  frameHeight: number;
  frames: FrameSprite[];
}

export interface FrameSprite {
  x: number; // rect in the image
  y: number;
  w: number;
  h: number;
  bbox: [number, number, number, number] | null; // opaque bounds [x0,y0,x1,y1) in cell coords, null if empty
  // Hit-test mask: 1 bit per pixel (alpha >= 128), row-major over w*h of the cell,
  // MSB first within each byte, base64. Test: (bytes[i >> 3] >> (7 - (i & 7))) & 1, i = y*w + x.
  mask: string;
}
