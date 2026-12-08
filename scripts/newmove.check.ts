// "Adding a new move needs no code change" (PLAN §3.2, §3.3, M5): `pnpm exec tsx scripts/newmove.check.ts`.
// On a scratch copy of assets/: (1) a new row PNG + one animations.json entry builds, validates and
// resolves to 6 frames with masks; (2) swapping an existing row's art builds with no other change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { maskBits, resolveAnim } from "../src/anim";
import { findPath } from "../src/overlay/graph";
import type { AnimationDef, AnimationsFile, SpritesFile } from "../src/types/assets";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "deskat-newmove-"));
const assets = join(tmp, "assets");
const rowsDir = join(assets, "characters/iris/animations");
const readPng = (p: string) => PNG.sync.read(readFileSync(p));

function build(name: string, anims: string) {
  const out = join(tmp, name);
  const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/build-assets.ts")], {
    cwd: ROOT,
    env: { ...process.env, DESKAT_ASSETS: assets, DESKAT_OUT: out, DESKAT_ANIMS: anims },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `${name} build failed:\n${r.stdout}\n${r.stderr}`);
  const sprites = JSON.parse(readFileSync(join(out, "sprites.json"), "utf8")) as SpritesFile;
  return { out, sprites, report: readFileSync(join(out, "report.txt"), "utf8") };
}

/** The atlas cells of row `id` are pixel-identical to `png`. */
function rowMatches(out: string, sprites: SpritesFile, id: string, png: PNG) {
  const atlas = readPng(join(out, "iris_atlas.png"));
  const f0 = sprites.characters.iris!.rows[id]!.frames[0]!;
  for (let y = 0; y < png.height; y++) {
    const a = ((f0.y + y) * atlas.width) * 4;
    if (!atlas.data.subarray(a, a + png.width * 4).equals(png.data.subarray(y * png.width * 4, (y + 1) * png.width * 4))) return false;
  }
  return true;
}

try {
  cpSync(join(ROOT, "assets"), assets, { recursive: true });

  // ---------- 1. a new row (not in the asset manifest) + one manifest entry ----------
  copyFileSync(join(rowsDir, "groom.png"), join(rowsDir, "groom2.png"));
  const real = JSON.parse(readFileSync(join(ROOT, "src/data/animations.json"), "utf8")) as AnimationsFile;
  const entry: AnimationDef = {
    id: "groom2", source: { row: "iris/groom2" }, frames: 6, fps: 8, playback: "loop", mirrorable: true, anchor: "feet",
    transitions: ["sit", "annoyed", "startle", "scruff_dangle"], mask: "iris/groom2", variety: true,
  };
  const file: AnimationsFile = { ...real, animations: [...real.animations.map((a) => (a.id === "sit" ? { ...a, transitions: [...a.transitions, "groom2"] } : a)), entry] };
  const animsPath = join(tmp, "animations.json");
  writeFileSync(animsPath, JSON.stringify(file, null, 2));

  const a = build("out-new", animsPath);
  const rows = a.sprites.characters.iris!.rows;
  assert.ok(rows.groom2, "groom2 row is in sprites.json");
  assert.equal(rows.groom2.frames.length, 6);
  const atlas = readPng(join(a.out, "iris_atlas.png"));
  assert.equal(atlas.height, 181 * Object.keys(rows).length, "atlas has one 181 px row per sprites.json row");
  assert.ok(rowMatches(a.out, a.sprites, "groom2", readPng(join(rowsDir, "groom2.png"))), "groom2 art is in the atlas");
  assert.match(a.report, /animations\.json: OK \(\d+ animations\)/, "validation passes");
  assert.doesNotMatch(a.report, /groom2: flagged variety but not reachable/);

  const r = resolveAnim(entry, a.sprites);
  assert.ok(typeof r !== "string", String(r));
  assert.equal(r.frames.length, 6);
  assert.equal(r.masks.length, 6);
  for (const m of r.masks) assert.ok(maskBits(m).some((b) => b === 1), "each mask has opaque pixels");
  assert.deepEqual(r.durations, Array(6).fill(125));
  const edges = (id: string) => file.animations.find((x) => x.id === id)?.transitions;
  assert.deepEqual(findPath(edges, "idle", "groom2"), ["idle", "stand_to_sit", "sit", "groom2"], "reachable through the transition graph");
  // Every real animation still resolves alongside the new one.
  for (const d of file.animations) assert.ok(typeof resolveAnim(d, a.sprites) !== "string", d.id);

  // ---------- 2. swap an existing row's art (walk <- run), real animations.json untouched ----------
  rmSync(join(rowsDir, "groom2.png"));
  copyFileSync(join(rowsDir, "run.png"), join(rowsDir, "walk.png"));
  const b = build("out-swap", join(ROOT, "src/data/animations.json"));
  assert.ok(rowMatches(b.out, b.sprites, "walk", readPng(join(rowsDir, "run.png"))), "walk row now holds the new art");
  assert.match(b.report, /animations\.json: OK/);
  const walk = real.animations.find((x) => x.id === "walk")!;
  const rw = resolveAnim(walk, b.sprites);
  assert.ok(typeof rw !== "string" && rw.frames.length === 6 && rw.masks.length === 6);

  console.log(`newmove.check ok: groom2 added (${Object.keys(rows).length} rows), walk swapped, no code changed`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
