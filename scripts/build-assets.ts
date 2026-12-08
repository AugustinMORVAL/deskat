// Build runtime sprite data from assets/ (read-only) into public/generated/.
// Usage: pnpm assets            (build + report + validate src/data/animations.json)
//        pnpm assets --selftest (same, then assert one decoded mask matches its PNG)
// Paths are configuration, never per-move code (scripts/newmove.check.ts builds a scratch copy):
//   DESKAT_ASSETS (default assets/), DESKAT_OUT (default public/generated/, wiped first),
//   DESKAT_ANIMS (default src/data/animations.json).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, copyFileSync, rmSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import type { AnimationsFile, Anchor, FrameSprite, RowSprites, SheetSprites, SpritesFile } from "../src/types/assets.ts";
import { findPath } from "../src/overlay/graph.ts";

const ROOT = join(import.meta.dirname, "..");
const ASSETS = resolve(process.env.DESKAT_ASSETS || join(ROOT, "assets"));
const CHAR_DIR = join(ASSETS, "characters/iris");
const OUT = resolve(process.env.DESKAT_OUT || join(ROOT, "public/generated"));
const FRAMES_PER_ROW = 6;

// Alignment tolerances (warnings only; art is final).
const TOL_BASELINE = 2; // px: lowest opaque row vs baselineY (feet)
const TOL_CENTER_X = 8; // px: horizontal centre of mass vs centerX (pose changes shift it a bit)
const TOL_TOP = 3; // px: topmost opaque row vs the row's median (top anchor)
const TOL_BOTTOM = 2; // px: lowest opaque row vs cell bottom (bottom_edge anchor)
const TOL_CELL_CENTER = 8; // px: bbox centre vs cell centre (center anchor)
const TOL_BBOX_JUMP = 12; // px: whole bbox translating more than this between consecutive frames of a loop

const errors: string[] = [];
const warnings: string[] = [];
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const readPng = (p: string) => PNG.sync.read(readFileSync(p));
const fmt = (v: number) => (v > 0 ? "+" : "") + (Number.isInteger(v) ? v : v.toFixed(1));
function pad(s: unknown, n: number) { return String(s).padEnd(n); }
const alphaAt = (png: PNG, x: number, y: number) => png.data[(y * png.width + x) * 4 + 3];

interface FrameStats {
  sprite: FrameSprite;
  comX: number | null; // horizontal centre of mass of opaque (>=128) pixels, cell coords
  semi: number; // 0 < alpha < 255
  holes: number; // alpha 0 pixels not reachable from the cell border through alpha 0
}

// Analyse one cell at (ox, oy) of size w x h in png.
function analyseCell(png: PNG, ox: number, oy: number, w: number, h: number): FrameStats {
  const bits = new Uint8Array(Math.ceil((w * h) / 8));
  let x0 = w, y0 = h, x1 = -1, y1 = -1, sumX = 0, n = 0, semi = 0;
  const clear = new Uint8Array(w * h); // 1 = fully transparent
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const a = alphaAt(png, ox + x, oy + y);
      const i = y * w + x;
      if (a === 0) clear[i] = 1;
      else if (a < 255) semi++;
      if (a >= 128) {
        bits[i >> 3] |= 1 << (7 - (i & 7));
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
        sumX += x;
        n++;
      }
    }
  // Flood the transparent region from the border (4-connected); what stays unreached is a hole.
  const stack: number[] = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  let reached = 0, total = 0;
  for (const c of clear) total += c;
  while (stack.length) {
    const i = stack.pop()!;
    if (clear[i] !== 1) continue;
    clear[i] = 2;
    reached++;
    const x = i % w;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (i >= w) stack.push(i - w);
    if (i + w < w * h) stack.push(i + w);
  }
  return {
    sprite: { x: ox, y: oy, w, h, bbox: n ? [x0, y0, x1 + 1, y1 + 1] : null, mask: Buffer.from(bits).toString("base64") },
    comX: n ? sumX / n + 0.5 : null,
    semi,
    holes: total - reached,
  };
}

// ---------- character rows ----------
const charManifest = readJson(join(CHAR_DIR, "manifest.json"));
const { frameWidth: FW, frameHeight: FH, baselineY, centerX } = charManifest;
const known: Record<string, any> = charManifest.animations;
const pngIds = readdirSync(join(CHAR_DIR, "animations")).filter((f) => f.endsWith(".png")).map((f) => basename(f, ".png"));
for (const id of Object.keys(known)) if (!pngIds.includes(id)) errors.push(`manifest row "${id}" has no PNG in animations/`);
const unknownIds = pngIds.filter((id) => !known[id]).sort();
for (const id of unknownIds) warnings.push(`row "${id}" is not in the asset manifest: using fps 8, loop true, anchor feet`);
const rowIds = [...pngIds.filter((id) => known[id]).sort((a, b) => known[a].atlasRow - known[b].atlasRow), ...unknownIds];

// animations.json (if present) wins over the asset manifest for anchor/playback in the checks below,
// using the animation whose id equals the row id (e.g. peek: manifest says feet, app says bottom_edge).
const animPath = resolve(process.env.DESKAT_ANIMS || join(ROOT, "src/data/animations.json"));
const animFile: AnimationsFile | null = existsSync(animPath) ? readJson(animPath) : null;
const appDef = (id: string) => animFile?.animations?.find((a) => a.id === id);

const atlas = new PNG({ width: FW * FRAMES_PER_ROW, height: FH * rowIds.length });
const rows: Record<string, RowSprites> = {};
const rowStats: Record<string, FrameStats[]> = {};
const flagged: string[] = []; // per-frame alignment / alpha findings

rowIds.forEach((id, rowIndex) => {
  const meta = known[id] ?? { frames: FRAMES_PER_ROW, fps: 8, loop: true, anchor: "feet" };
  const png = readPng(join(CHAR_DIR, "animations", `${id}.png`));
  if (meta.frames !== FRAMES_PER_ROW) errors.push(`${id}: manifest says ${meta.frames} frames, expected ${FRAMES_PER_ROW}`);
  if (png.width !== FW * FRAMES_PER_ROW || png.height !== FH) {
    errors.push(`${id}: PNG is ${png.width}x${png.height}, expected ${FW * FRAMES_PER_ROW}x${FH}`);
    return;
  }
  PNG.bitblt(png, atlas, 0, 0, png.width, FH, 0, rowIndex * FH);
  const stats = Array.from({ length: FRAMES_PER_ROW }, (_, f) => analyseCell(atlas, f * FW, rowIndex * FH, FW, FH));
  rowStats[id] = stats;
  rows[id] = { anchor: meta.anchor as Anchor, fps: meta.fps, loop: meta.loop, frames: stats.map((s) => s.sprite) };

  // Alignment checks.
  const anchor: Anchor = appDef(id)?.anchor ?? meta.anchor;
  const loops = appDef(id) ? appDef(id)!.playback === "loop" : meta.loop;
  if (anchor !== meta.anchor) warnings.push(`${id}: asset manifest anchor "${meta.anchor}", animations.json says "${anchor}" (checked as "${anchor}")`);
  const tops = stats.map((s) => s.sprite.bbox?.[1] ?? 0).sort((a, b) => a - b);
  const medianTop = tops[tops.length >> 1];
  stats.forEach((s, f) => {
    const b = s.sprite.bbox;
    const at = `${id}[${f}]`;
    if (!b) return flagged.push(`${at}: empty frame`);
    const issues: string[] = [];
    if (anchor === "feet" && Math.abs(b[3] - 1 - baselineY) > TOL_BASELINE) issues.push(`feet at y=${b[3] - 1} (${fmt(b[3] - 1 - baselineY)} vs baseline ${baselineY})`);
    if (anchor === "top" && Math.abs(b[1] - medianTop) > TOL_TOP) issues.push(`top at y=${b[1]} (${fmt(b[1] - medianTop)} vs row median ${medianTop})`);
    if (anchor === "bottom_edge" && FH - b[3] > TOL_BOTTOM) issues.push(`bottom at y=${b[3] - 1}, ${FH - b[3]}px above cell bottom`);
    if (anchor === "center") {
      const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
      if (Math.hypot(cx - FW / 2, cy - FH / 2) > TOL_CELL_CENTER) issues.push(`bbox centre (${cx},${cy}) vs cell centre (${FW / 2},${FH / 2})`);
    }
    if (anchor !== "center" && Math.abs(s.comX! - centerX) > TOL_CENTER_X) issues.push(`centre of mass x=${s.comX!.toFixed(1)} (${fmt(s.comX! - centerX)} vs centerX ${centerX})`);
    // Loop jitter: the whole bbox translating between consecutive frames, i.e. both opposite edges
    // moving the same way (a head dipping or a tail swinging moves one edge only and is ignored).
    // Loops only, including last -> first.
    const nb = stats[(f + 1) % FRAMES_PER_ROW].sprite.bbox;
    if (loops && nb) {
      const shift = (d0: number, d1: number) => (d0 * d1 > 0 ? Math.sign(d0) * Math.min(Math.abs(d0), Math.abs(d1)) : 0);
      const dx = shift(nb[0] - b[0], nb[2] - b[2]), dy = shift(nb[1] - b[1], nb[3] - b[3]);
      if (Math.max(Math.abs(dx), Math.abs(dy)) > TOL_BBOX_JUMP) issues.push(`bbox shifts (${fmt(dx)},${fmt(dy)})px to frame ${(f + 1) % FRAMES_PER_ROW}`);
    }
    if (issues.length) flagged.push(`${at}: ${issues.join("; ")}`);
  });
});

// ---------- proportions (docs/MOTION.md, "The rule: the cat keeps its proportions") ----------
// Scale cue = silhouette area vs idle frame areas (median), checked against a band per pose family:
// standing/sitting/lying ±15% (≈ ±8% linear), airborne/stretched ±25%. Eye-based cues (iris blob size or
// height) were tried and rejected: at ~9 px per iris they read the original sheet's own rows 20-40% off.
// Cropped-by-design rows are exempt (ponytail: id list; add an AnimationDef field if more appear).
const CROPPED = new Set(["peek", "sit_in_box"]);
const STRETCHED = new Set(["run", "jump", "pounce", "zoomies", "stretch", "startle", "tail_chase", "belly_up", "hang", "climb", "scruff_dangle"]);
const areaBand = (id: string) => (STRETCHED.has(id) ? 0.25 : 0.15);
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const areaOf = (f: FrameSprite) => Buffer.from(f.mask, "base64").reduce((t, b) => { for (; b; b &= b - 1) t++; return t; }, 0);
const propLines: string[] = [];
if (rows.idle) {
  const idleArea = median(rows.idle.frames.map(areaOf));
  propLines.push(`${pad("row", 20)}${pad("area/idle", 13)}${pad("median", 8)}${pad("scale", 7)}${pad("band", 6)}`);
  for (const id of rowIds) {
    if (!rows[id] || id === "idle") continue;
    const areas = rows[id].frames.map((f) => areaOf(f) / idleArea), med = median(areas), band = areaBand(id);
    let verdict = "";
    if (CROPPED.has(id)) verdict = "exempt (cropped)";
    else if (Math.abs(med - 1) > band) {
      verdict = "DRIFT";
      warnings.push(`${id}: drawn at ~${Math.round(Math.sqrt(med) * 100)}% of idle's scale (area ${med.toFixed(2)}x idle, band ±${band * 100}%); see proportions.png`);
    }
    propLines.push(`${pad(id, 20)}${pad(`${Math.min(...areas).toFixed(2)}..${Math.max(...areas).toFixed(2)}`, 13)}${pad(med.toFixed(2), 8)}${pad(Math.sqrt(med).toFixed(2), 7)}${pad(`±${band * 100}%`, 6)}${verdict}`);
  }
}

// Onion skin: every row's frame 0 at 50% over idle frame 0 (idle drawn as a pale grey silhouette, feet aligned:
// bbox bottoms on idle's), 7 per line in atlas order.
function onionSkin(): PNG {
  const cols = 7, ids = rowIds.filter((id) => rows[id]);
  const out = new PNG({ width: cols * FW, height: Math.ceil(ids.length / cols) * FH });
  out.data.fill(255);
  const idleRow = rowIds.indexOf("idle"), idleBottom = rows.idle.frames[0].bbox?.[3] ?? FH;
  const blend = (sx: number, sy: number, dx: number, dy: number, k: number) => {
    const si = (sy * atlas.width + sx) * 4, di = (dy * out.width + dx) * 4;
    if (atlas.data[si + 3] < 128) return;
    const [r, g, b] = atlas.data.subarray(si, si + 3), grey = 140 + (0.3 * r + 0.59 * g + 0.11 * b) * 0.45;
    for (let c = 0; c < 3; c++) out.data[di + c] = k < 1 ? Math.round(atlas.data[si + c] * k + out.data[di + c] * (1 - k)) : grey;
  };
  ids.forEach((id, n) => {
    const ox = (n % cols) * FW, oy = Math.floor(n / cols) * FH, r = rowIds.indexOf(id);
    const shift = idleBottom - (rows[id].frames[0].bbox?.[3] ?? idleBottom);
    for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) blend(x, idleRow * FH + y, ox + x, oy + y, 1);
    for (let y = 0; y < FH; y++) {
      const ty = y + shift;
      if (ty >= 0 && ty < FH) for (let x = 0; x < FW; x++) blend(x, r * FH + y, ox + x, oy + ty, 0.5);
    }
  });
  return out;
}

// ---------- objects & effects (horizontal strips) ----------
const sheetStats: Record<string, FrameStats[]> = {};
function buildSheets(dir: string, outDir: string, outRel: string): Record<string, SheetSprites> {
  const items: Record<string, any> = readJson(join(dir, "manifest.json")).items;
  const out: Record<string, SheetSprites> = {};
  mkdirSync(join(OUT, outDir), { recursive: true });
  const entries: [string, string, number, number, number][] = []; // key, file, fw, fh, frames
  for (const [id, it] of Object.entries(items)) {
    if (it.layers) for (const [layer, file] of Object.entries<string>(it.layers)) entries.push([`${id}_${layer}`, file, it.width, it.height, it.frames]);
    else entries.push([id, it.file, it.frameWidth, it.frameHeight, it.frames]);
  }
  for (const [key, file, fw, fh, frames] of entries) {
    const png = readPng(join(dir, file));
    if (png.width !== fw * frames || png.height !== fh) {
      errors.push(`${dir}/${file}: PNG is ${png.width}x${png.height}, expected ${fw * frames}x${fh}`);
      continue;
    }
    copyFileSync(join(dir, file), join(OUT, outDir, file));
    const stats = Array.from({ length: frames }, (_, f) => analyseCell(png, f * fw, 0, fw, fh));
    sheetStats[key] = stats;
    out[key] = { image: `${outRel}/${file}`, frameWidth: fw, frameHeight: fh, frames: stats.map((s) => s.sprite) };
  }
  return out;
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const objects = buildSheets(join(ASSETS, "objects"), "objects", "objects");
const effects = buildSheets(join(ASSETS, "effects"), "effects", "effects");

writeFileSync(join(OUT, "iris_atlas.png"), PNG.sync.write(atlas));
if (rows.idle) writeFileSync(join(OUT, "proportions.png"), PNG.sync.write(onionSkin()));
const sprites: SpritesFile = {
  version: 1,
  characters: { iris: { image: "iris_atlas.png", frameWidth: FW, frameHeight: FH, baselineY, centerX, rows } },
  objects,
  effects,
};
writeFileSync(join(OUT, "sprites.json"), JSON.stringify(sprites));

// ---------- validate src/data/animations.json ----------
const animErrors: string[] = [];
let animStatus = "missing";
if (!animFile) warnings.push("src/data/animations.json not found: skipped validation");
else {
  const file = animFile;
  const anims = file.animations ?? [];
  const ids = new Set<string>();
  for (const a of anims) {
    if (ids.has(a.id)) animErrors.push(`duplicate id "${a.id}"`);
    ids.add(a.id);
  }
  const used = new Set<string>();
  const rowOf = (ref: string) => (ref?.startsWith(`${file.character}/`) ? ref.slice(file.character.length + 1) : undefined);
  for (const a of anims) {
    const e = (m: string) => animErrors.push(`${a.id}: ${m}`);
    const row = rowOf(a.source?.row);
    if (!row || !rows[row]) { e(`source.row "${a.source?.row}" is not a generated row`); continue; }
    used.add(row);
    if (!rows[rowOf(a.mask) ?? ""]) e(`mask "${a.mask}" is not a generated row`);
    const n = rows[row].frames.length;
    for (const i of a.source.frames ?? []) if (!Number.isInteger(i) || i < 0 || i >= n) e(`source frame ${i} out of range 0..${n - 1}`);
    const resolved = a.source.frames?.length ?? n;
    if (a.frames !== resolved) e(`frames=${a.frames} but source resolves to ${resolved}`);
    if (a.durations && a.durations.length !== a.frames) e(`durations has ${a.durations.length} entries, frames=${a.frames}`);
    if (!a.fps && !a.durations) e(`needs fps or durations`);
    for (const v of a.vary ?? []) if (a.playback !== "loop" || !(0 <= v.from && v.from <= v.to && v.to < a.frames)) e(`vary ${v.from}..${v.to}: loops only, within 0..${a.frames - 1}`);
    for (const ev of a.events ?? []) if (ev.frame < 0 || ev.frame >= a.frames) e(`event "${ev.name}" frame ${ev.frame} out of range`);
    for (const t of a.transitions ?? []) if (!ids.has(t)) e(`transition to unknown id "${t}"`);
    for (const fx of a.effects ?? []) {
      const pool = fx.kind === "object" ? objects : effects;
      if (!pool[fx.id]) e(`${fx.kind} "${fx.id}" not found in generated ${fx.kind}s`);
    }
  }
  const required: Record<string, string[]> = {
    jump: ["take_off", "land"], pounce: ["take_off", "land"],
    sit_swat: ["swat_hit"], bat_cursor: ["swat_hit"], knock_off: ["swat_hit"],
    lie_down_to_sleep: ["asleep"],
  };
  for (const [id, names] of Object.entries(required)) {
    const a = anims.find((x) => x.id === id);
    if (!a) { animErrors.push(`missing animation "${id}"`); continue; }
    for (const name of names) if (!a.events?.some((ev) => ev.name === name)) animErrors.push(`${id}: missing event "${name}"`);
  }
  for (const r of rowIds) if (!used.has(r)) animErrors.push(`asset row "${r}" is not referenced by any animation`);
  const edges = (id: string) => anims.find((x) => x.id === id)?.transitions;
  for (const a of anims) if (a.variety && !findPath(edges, "sit", a.id)) warnings.push(`${a.id}: flagged variety but not reachable from "sit" (add "${a.id}" to sit's transitions)`);
  animStatus = animErrors.length ? `FAILED (${animErrors.length} errors)` : `OK (${anims.length} animations)`;
}

// ---------- report ----------
const lines: string[] = [];
lines.push(`deskat asset report  (${rowIds.length} rows, ${rowIds.length * FRAMES_PER_ROW} frames)`);
lines.push(`tolerances: baseline ±${TOL_BASELINE}px, centre of mass x ±${TOL_CENTER_X}px, top ±${TOL_TOP}px of row median, bottom_edge ≤${TOL_BOTTOM}px, center anchor ±${TOL_CELL_CENTER}px, loop bbox shift >${TOL_BBOX_JUMP}px (incl. last→first)`);
lines.push("");
lines.push(`${pad("row", 20)}${pad("anchor", 12)}${pad("frames", 8)}${pad("feet y", 12)}${pad("com x", 14)}${pad("semi px", 10)}${pad("holes", 8)}flagged`);
const range = (v: number[]) => (v.length ? (Math.min(...v) === Math.max(...v) ? `${Math.min(...v)}` : `${Math.min(...v)}..${Math.max(...v)}`) : "-");
for (const id of rowIds) {
  const st = rowStats[id];
  if (!st) continue;
  const nFlag = flagged.filter((l) => l.startsWith(`${id}[`)).length;
  lines.push(`${pad(id, 20)}${pad(rows[id].anchor, 12)}${pad(st.length, 8)}${pad(range(st.map((s) => (s.sprite.bbox ? s.sprite.bbox[3] - 1 : NaN)).filter((v) => !isNaN(v))), 12)}${pad(range(st.filter((s) => s.comX !== null).map((s) => Math.round(s.comX!))), 14)}${pad(st.reduce((t, s) => t + s.semi, 0), 10)}${pad(st.reduce((t, s) => t + s.holes, 0), 8)}${nFlag || ""}`);
}
lines.push("");
for (const [id, st] of Object.entries(sheetStats)) lines.push(`${pad(id, 20)}${pad("sheet", 12)}${pad(st.length, 8)}${pad("", 26)}${pad(st.reduce((t, s) => t + s.semi, 0), 10)}${st.reduce((t, s) => t + s.holes, 0)}`);
lines.push("");
if (propLines.length) lines.push(`proportions vs idle (silhouette area; scale = sqrt(area); band ±15% standing/sitting/lying, ±25% airborne/stretched; onion skin: proportions.png):`, ...propLines.map((l) => "  " + l), "");
lines.push(`alignment-flagged frames (${flagged.length}):`);
lines.push(...(flagged.length ? flagged.map((l) => "  " + l) : ["  none"]));
lines.push("", "holes per frame (transparent px enclosed by opaque px; small ones are usually gaps between legs/tail):");
for (const [id, st] of [...Object.entries(rowStats), ...Object.entries(sheetStats)])
  if (st.some((s) => s.holes)) lines.push(`  ${pad(id, 20)}${st.map((s) => s.holes).join(" ")}`);
if (warnings.length) lines.push("", "warnings:", ...warnings.map((w) => "  " + w));
lines.push("", `animations.json: ${animStatus}`, ...animErrors.map((e) => "  " + e));
if (errors.length) lines.push("", "ERRORS:", ...errors.map((e) => "  " + e));
const report = lines.join("\n") + "\n";
writeFileSync(join(OUT, "report.txt"), report);
console.log(report);

if (process.argv.includes("--selftest")) {
  const decode = (f: FrameSprite, x: number, y: number) => {
    const bytes = Buffer.from(f.mask, "base64"), i = y * f.w + x;
    return (bytes[i >> 3] >> (7 - (i & 7))) & 1;
  };
  const f0 = sprites.characters.iris.rows.idle.frames[0];
  const b = f0.bbox!;
  const idle = readPng(join(CHAR_DIR, "animations/idle.png"));
  let opaque: [number, number] | undefined;
  for (let y = b[1]; y < b[3] && !opaque; y++) for (let x = b[0]; x < b[2]; x++) if (alphaAt(idle, x, y) === 255) { opaque = [x, y]; break; }
  assert.ok(opaque, "idle[0] has an opaque pixel");
  assert.equal(decode(f0, ...opaque), 1, "known opaque pixel decodes to 1");
  assert.equal(decode(f0, 0, 0), 0, "corner pixel decodes to 0");
  assert.equal(decode(f0, f0.w - 1, f0.h - 1), 0, "far corner decodes to 0");
  for (let y = 0; y < f0.h; y++) for (let x = 0; x < f0.w; x++) assert.equal(decode(f0, x, y), alphaAt(idle, x, y) >= 128 ? 1 : 0);
  console.log("selftest OK");
}

if (errors.length || animErrors.length) process.exit(1);
