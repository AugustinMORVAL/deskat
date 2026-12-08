// Runnable check for the M4 world logic: `pnpm exec tsx scripts/world.check.ts`.
import assert from "node:assert/strict";
import type { MonitorInfo, WorldWindow } from "../src/types/ipc";
import { buildPlatforms, launch, platformUnder, reachable, subtract } from "../src/overlay/platforms";
import { stepBody, type Body } from "../src/overlay/toys";

// 1. occlusion: a window's top edge minus the windows in front of it (and the Dock)
assert.deepEqual(subtract([0, 100], [[20, 30], [50, 120]]), [[0, 20], [30, 50]]);
const mon: MonitorInfo = {
  id: "1", primary: true, frame: { x: 0, y: 0, w: 1000, h: 800 }, workArea: { x: 0, y: 25, w: 1000, h: 705 }, scaleFactor: 2, groundY: 730,
  dock: { x: 300, y: 730, w: 400, h: 70 },
};
const win = (id: number, z: number, x: number, y: number, w: number, h: number): WorldWindow => ({ id, z, owner: "t", fullScreen: false, bounds: { x, y, w, h } });
const plats = buildPlatforms([mon], [
  win(1, 0, 400, 150, 300, 300), // front: covers back's top edge over x 400..700
  win(2, 1, 100, 200, 800, 400), // back: top edge y=200, visible 100..400 and 700..900
  win(3, 2, 0, 20, 500, 100), // top above the work area + headroom: not walkable
  win(4, 3, 750, 640, 200, 100), // low window right of the Dock
]);
const at = (y: number) => plats.filter((p) => p.y === y).map((p) => [p.x0, p.x1]);
assert.deepEqual(at(200), [[100, 400], [700, 900]], "back window top cut by the front window");
assert.deepEqual(at(150), [[400, 700]]);
assert.deepEqual(at(20), [], "maximized-style top under the menu bar skipped");
assert.deepEqual(at(730), [[300, 700]], "Dock top");
assert.deepEqual(at(800), [[0, 300], [700, 1000]], "screen bottom minus the Dock");
// side-by-side screens share one floor
const right: MonitorInfo = { ...mon, id: "2", primary: false, frame: { x: 1000, y: 0, w: 800, h: 800 }, workArea: { x: 1000, y: 0, w: 800, h: 800 }, dock: null };
assert.deepEqual(buildPlatforms([{ ...mon, dock: null }, right], []).map((p) => [p.x0, p.x1, p.y]), [[0, 1800, 800]]);

// 2. platformUnder: highest surface at or below the feet
assert.equal(platformUnder(plats, 200, 100)?.y, 200);
assert.equal(platformUnder(plats, 500, 100)?.y, 150);
assert.equal(platformUnder(plats, 500, 160)?.y, 730, "below the front window's top: the Dock");
assert.equal(platformUnder(plats, 200, 300)?.y, 800);
assert.equal(platformUnder(plats, 1000.5, 790), null);
assert.equal(platformUnder(plats, 1030, 790, 40)?.y, 800, "edge slack lets the floor extend offscreen");

// 3. a jump's launch velocity lands on its target (same integration as cat.ts: v then x, small dt)
for (const [x0, y0, tx, ty] of [[0, 730, 120, 600], [0, 600, -200, 800], [50, 500, 50, 380]] as const) {
  const g = 1300;
  const l = launch(x0, y0, tx, ty, g, 14);
  let [x, y, vy, t] = [x0, y0, l.vy, 0];
  const s = 1 / 2000;
  for (; t < 10 && !(vy > 0 && y >= ty); t += s) {
    vy += g * s;
    x += l.vx * s;
    y += vy * s;
  }
  assert.ok(Math.abs(x - tx) < 2 && Math.abs(y - ty) < 2, `jump to ${tx},${ty} landed at ${x.toFixed(1)},${y.toFixed(1)}`);
  assert.ok(Math.abs(t - l.t) < 0.01);
}
const js = reachable(plats, platformUnder(plats, 500, 730)!, 500, 730, 0.5, 90, 91);
assert.ok(!js.some((j) => j.p.y === 200), "too high to jump");
assert.deepEqual(js.filter((j) => j.p.y === 640).map((j) => [j.sx, j.tx]), [[654.5, 795]], "Dock end -> low window");
assert.ok(js.every((j) => j.p.y !== 800 || j.tx < 300 || j.tx > 700), "drops land beyond the Dock's ends");

// 4. a dropped ball bounces and comes to rest on the window top below it, then rolls to a stop
const ball: Body = { x: 200, y: 0, vx: 60, vy: 0, rot: 0, vrot: 0, rest: false, ghost: false, bounce: 0.55, friction: 0.9, rolled: 0 };
let bounces = 0;
for (let i = 0; i < 2000 && !(ball.rest && ball.vx === 0); i++) {
  const vy = ball.vy;
  stepBody(ball, 1 / 60, plats, 0.5);
  if (vy > 0 && ball.vy < 0) bounces++;
}
assert.ok(ball.rest && ball.vx === 0, "came to rest");
assert.equal(ball.y, 200);
assert.ok(bounces >= 2, `bounced ${bounces}x`);
assert.ok(ball.x > 200 && ball.x < 400, "rolled a bit, stayed on its ledge");

console.log(`world.check ok: ${plats.length} platforms, ball rested at x=${ball.x.toFixed(0)} after ${bounces} bounces`);
