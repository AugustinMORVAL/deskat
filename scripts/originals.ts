// Rebuild the 8 core rows from a sheet (default: the original pipeline/reference/iris.png; or a newly
// generated one with the same layout: 8 rows x 6 cells of 181 px, rows in ROWS order, cat facing right,
// near-black background) into assets/characters/iris/animations/<id>.png, plus iris_atlas.png.
// Run: pnpm exec tsx scripts/originals.ts [sheet.png] [--debug]
//
// - Background removal: the sheet background is near-black noise (max channel <= BG_MAX); the art's own
//   outline is a dark brown (~#19110e, max channel ~25). Background = pixels <= BG_MAX reachable from the
//   sheet border; everything else is opaque (alpha strictly 0/255; the AA ring between outline and
//   background is dark, so it reads as outline: no halo). Enclosed near-black pockets of HOLE_MIN+ px are
//   background too (gaps between legs/tail closed by the outline) unless they touch the green iris (a pupil).
//   Opaque blobs < SPECK px are noise.
// - Each blob belongs to the cell holding its centre (a frame may overhang its cell in the sheet).
// - No rescaling: the sheet is the reference scale.
// - Alignment: x = opaque centre of mass on centerX (the build-assets metric), clamped so no pixel leaves
//   the cell. y = lowest supporting paw (tail tip excluded) on baselineY, per frame; AIRBORNE frames get
//   their take-off frame's dy instead, so they keep the height drawn in the sheet.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";

const ROOT = join(import.meta.dirname, "..");
const SHEET = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(ROOT, "pipeline/reference/iris.png");
const CHAR = join(ROOT, "assets/characters/iris");
const CELL = 181, COLS = 6;
const BG_MAX = 8; // background noise ceiling (max channel); histogram minimum between noise and outline
const HOLE_MIN = 12; // enclosed near-black pocket at least this big = background seen through a gap
const SPECK = 30;
const GREEN_MIN = 6;
const ROWS = ["idle", "walk", "run", "stand_to_sit", "lie_down_to_sleep", "jump", "sit_swat", "stretch"];
// Airborne frames keep their sheet height relative to the take-off frame (dy of that frame).
// Empty: the runtime jump physics supplies the height (src/overlay/cat.ts), so every jump frame sits on the
// baseline like run's flight frames; drawn heights on top of the arc popped at touchdown.
const AIRBORNE: Record<string, { frames: number[]; takeOff: number }> = {};
const debug = process.argv.includes("--debug");

const man = JSON.parse(readFileSync(join(CHAR, "manifest.json"), "utf8"));
const { baselineY, centerX } = man as { baselineY: number; centerX: number };
const sheet = PNG.sync.read(readFileSync(SHEET));
const W = sheet.width, H = sheet.height;
if (W !== CELL * COLS || H !== CELL * ROWS.length) throw new Error(`sheet is ${W}x${H}`);
const px = (i: number) => Math.max(sheet.data[i * 4], sheet.data[i * 4 + 1], sheet.data[i * 4 + 2]);

// Flood-fill helper over the whole sheet. Returns component label per pixel (0 = not in `inSet`).
function label(inSet: (i: number) => boolean, conn8: boolean) {
  const lab = new Int32Array(W * H);
  const sizes: number[] = [0];
  const stack: number[] = [];
  for (let s = 0; s < W * H; s++) {
    if (lab[s] || !inSet(s)) continue;
    const id = sizes.length;
    let n = 0;
    lab[s] = id;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop()!, x = i % W, y = (i / W) | 0;
      n++;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || (!conn8 && dx && dy)) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const j = ny * W + nx;
          if (!lab[j] && inSet(j)) { lab[j] = id; stack.push(j); }
        }
    }
    sizes.push(n);
  }
  return { lab, sizes };
}

// 1. background = dark pixels connected to the border, plus big enclosed dark pockets.
const dark = label((i) => px(i) <= BG_MAX, false);
const borderIds = new Set<number>();
for (let x = 0; x < W; x++) borderIds.add(dark.lab[x]).add(dark.lab[(H - 1) * W + x]);
for (let y = 0; y < H; y++) borderIds.add(dark.lab[y * W]).add(dark.lab[y * W + W - 1]);
// Enclosed pockets: a gap between legs/tail is ringed by the brown outline; a near-black pupil touches the
// green iris. Pocket = background unless any ring pixel is green (g > r + GREEN_MIN).
const ringGreen = new Uint32Array(dark.sizes.length);
for (let i = 0; i < W * H; i++) {
  const id = dark.lab[i];
  if (!id || borderIds.has(id)) continue;
  const x = i % W, y = (i / W) | 0;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const j = (y + dy) * W + x + dx;
    if (!dark.lab[j] && sheet.data[j * 4 + 1] > sheet.data[j * 4] + GREEN_MIN) ringGreen[id]++;
  }
}
const pocket = dark.sizes.map((n, id) => !borderIds.has(id) && n >= HOLE_MIN && !ringGreen[id]);
if (debug) dark.sizes.forEach((n, id) => { if (!borderIds.has(id) && n >= HOLE_MIN) { const i0 = dark.lab.indexOf(id), cx = i0 % W, cy = (i0 / W) | 0; console.log(`pocket ${ROWS[(cy / CELL) | 0]}[${(cx / CELL) | 0}] at (${cx % CELL},${cy % CELL}): ${n} px, green ring px ${ringGreen[id]} -> ${pocket[id] ? "background" : "kept"}`); } });
const isBg = (i: number) => dark.lab[i] > 0 && (borderIds.has(dark.lab[i]) || pocket[dark.lab[i]]);

// 2. opaque blobs, assigned to the cell of their centre; specks dropped.
const fg = label((i) => !isBg(i), true);
const sumX = new Float64Array(fg.sizes.length), sumY = new Float64Array(fg.sizes.length);
for (let i = 0; i < W * H; i++) if (fg.lab[i]) { sumX[fg.lab[i]] += i % W; sumY[fg.lab[i]] += (i / W) | 0; }
const cellOf = fg.sizes.map((n, id) => (id && n >= SPECK ? Math.floor(sumY[id] / n / CELL) * COLS + Math.floor(sumX[id] / n / CELL) : -1));

type Frame = { pts: number[] }; // sheet pixel indices
const frames: Frame[] = Array.from({ length: ROWS.length * COLS }, () => ({ pts: [] }));
for (let i = 0; i < W * H; i++) { const c = cellOf[fg.lab[i]]; if (c >= 0) frames[c].pts.push(i); }

// Lowest supporting paw, sheet coords: the lowest opaque pixel, ignoring the columns far behind the body's
// centre of mass (> TAIL_BEHIND px to the left; the cat faces right), where only a resting tail tip reaches
// the ground (hind paws stay within ~55 px of the centre in every pose of the sheet).
const TAIL_BEHIND = 60;
function ground(f: Frame): { y: number; note: string } {
  let cx = 0;
  for (const i of f.pts) cx += i % W;
  cx /= f.pts.length;
  let y = -1, raw = -1;
  for (const i of f.pts) {
    const py = (i / W) | 0;
    raw = Math.max(raw, py);
    if (i % W >= cx - TAIL_BEHIND) y = Math.max(y, py);
  }
  return { y, note: raw !== y ? `tail tip ${raw - y}px lower ignored` : "" };
}

// Row alignment: the whole row moves by one (dx, dy), so the body sway, head moves and the gallop's
// flight lift drawn in the sheet survive (per-frame re-centring cancelled them: the body slid back as
// the head moved forward, and run never left the ground). The row's anchor frame (the one that connects
// to the base pose) puts its centre of mass on `x`: centerX, or where another row's frame ended up
// (sit = stand_to_sit f5), so switching rows does not pop. The row's lowest supporting paw sits on
// baselineY. `jump` stays per-frame: the runtime physics supply its arc and drift (cat.ts).
const ANCHOR: Record<string, { frame: number; like?: [string, number] }> = {
  idle: { frame: 0 }, walk: { frame: 0 }, run: { frame: 0 }, stand_to_sit: { frame: 0 }, stretch: { frame: 0 },
  sit_swat: { frame: 0, like: ["stand_to_sit", 5] }, lie_down_to_sleep: { frame: 0, like: ["stand_to_sit", 5] },
};
const placedX: Record<string, number[]> = {}; // final centre of mass x per frame, per row
const atlasRows: Record<string, PNG> = {};
for (const [r, id] of ROWS.entries()) {
  const row = new PNG({ width: CELL * COLS, height: CELL });
  const fs = frames.slice(r * COLS, r * COLS + COLS);
  const grounds = fs.map(ground);
  const air = AIRBORNE[id];
  const dyOf = (c: number) => baselineY - (grounds[c].y - r * CELL);
  const geo = fs.map((f, c) => {
    let sx = 0, x0 = CELL, x1 = -1;
    for (const i of f.pts) { const x = (i % W) - c * CELL; sx += x; x0 = Math.min(x0, x); x1 = Math.max(x1, x); }
    return { comX: sx / f.pts.length + 0.5, lo: -x0, hi: CELL - 1 - x1 }; // comX: build-assets metric (pixel centres)
  });
  const a = ANCHOR[id];
  let rowDx = 0, rowDy = 0;
  if (a) {
    const want = a.like ? placedX[a.like[0]]![a.like[1]]! : centerX;
    // never push art out of the cell: clamp to every frame's room
    rowDx = Math.max(Math.max(...geo.map((g) => g.lo)), Math.min(Math.min(...geo.map((g) => g.hi)), Math.round(want - geo[a.frame]!.comX)));
    rowDy = baselineY - (Math.max(...grounds.map((g) => g.y)) - r * CELL);
  }
  placedX[id] = [];
  const lines: string[] = [];
  fs.forEach((f, c) => {
    const { comX, lo, hi } = geo[c]!;
    const dx = a ? rowDx : Math.max(lo, Math.min(hi, Math.round(centerX - comX)));
    const dy = a ? rowDy : air?.frames.includes(c) ? dyOf(air.takeOff) : dyOf(c);
    placedX[id]!.push(comX + dx);
    let clipped = 0;
    for (const i of f.pts) {
      const x = (i % W) - c * CELL + dx, y = ((i / W) | 0) - r * CELL + dy;
      if (x < 0 || y < 0 || x >= CELL || y >= CELL) { clipped++; continue; }
      const o = (y * row.width + c * CELL + x) * 4;
      row.data[o] = sheet.data[i * 4];
      row.data[o + 1] = sheet.data[i * 4 + 1];
      row.data[o + 2] = sheet.data[i * 4 + 2];
      row.data[o + 3] = 255;
    }
    lines.push(`  f${c}: ${f.pts.length} px, dx ${dx}, dy ${dy}${clipped ? `, CLIPPED ${clipped}` : ""}${debug ? `, comX ${(comX + dx).toFixed(1)}, ${grounds[c].note}` : ""}`);
  });
  writeFileSync(join(CHAR, "animations", `${id}.png`), PNG.sync.write(row));
  atlasRows[id] = row;
  console.log(`${id}${air ? ` (frames ${air.frames} keep their sheet height vs take-off frame ${air.takeOff})` : ""}\n${lines.join("\n")}`);
}

// iris_atlas.png: every manifest row stacked by atlasRow (the 20 other rows are copied unchanged).
const ids = Object.keys(man.animations).sort((a, b) => man.animations[a].atlasRow - man.animations[b].atlasRow);
const atlas = new PNG({ width: CELL * COLS, height: CELL * ids.length });
for (const id of ids) {
  const src = atlasRows[id] ?? PNG.sync.read(readFileSync(join(CHAR, man.animations[id].file)));
  PNG.bitblt(src, atlas, 0, 0, CELL * COLS, CELL, 0, man.animations[id].atlasRow * CELL);
}
writeFileSync(join(CHAR, "iris_atlas.png"), PNG.sync.write(atlas));

