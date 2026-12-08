// Runs the cat (src/overlay/pet.ts) for 2 simulated hours with a wandering, sometimes waving cursor,
// clicks and drags: it must stay on screen, never stall, and every pose must start from the pose
// the previous one ended in.  Run: npx tsx scripts/pet.check.ts
import assert from "node:assert/strict";
import { Pet, type Particle } from "../src/overlay/pet";

const [LO, HI, GROUND] = [60, 1450, 900];
let t = 0;
let cursor = { x: 700, y: 500 };
const emitted: Particle[] = [];
const pet = new Pet(
  { bounds: () => [LO, HI], ground: () => GROUND, cursor: () => cursor, emit: (p) => emitted.push(p), now: () => t },
  () => [-60, -110, 60, 0],
);
pet.x = 700;
pet.y = 100;

const STAND = new Set(["idle", "walk", "run", "stretch"]);
const seen = new Set<string>();
let lastStep: unknown = null;
let stepsStarted = 0;
const dt = 1 / 60;
for (let i = 0; i < 60 * 60 * 120; i++) {
  t += dt;
  // cursor: mostly still, sometimes waved fast near the cat, sometimes resting on it
  const phase = Math.floor(t / 7) % 6;
  if (phase === 1) cursor = { x: pet.x + 300 * Math.sin(t * 9), y: GROUND - 120 };
  else if (phase === 3) cursor = { x: pet.x, y: GROUND - 40 };
  if (i % 9000 === 4000) pet.click();
  if (i % 20000 === 7000 && !pet.airborne) {
    pet.grab();
    for (let k = 0; k < 30; k++) {
      cursor = { x: cursor.x + 15, y: 300 };
      t += dt;
      pet.tick(dt);
      seen.add(pet.cur[0]);
    }
    pet.drop();
  }
  if (i % 50000 === 100) pet.forceNap();
  if (i % 50000 === 30000) pet.wake();

  pet.tick(dt);
  const [row] = pet.cur;
  seen.add(row);
  assert.ok(pet.x >= LO && pet.x <= HI, `x ${pet.x} off screen`);
  assert.ok(pet.y <= GROUND + 1e-6, `y ${pet.y} below the floor`);
  if (!pet.airborne && pet.step && pet.step !== lastStep) {
    stepsStarted++;
    if (STAND.has(row)) assert.equal(pet.posture, "stand", `${row} started while ${pet.posture}`);
    if (row === "sit_swat") assert.equal(pet.posture, "sit", `sit_swat started while ${pet.posture}`);
  }
  lastStep = pet.step;
}
assert.ok(stepsStarted > 2000, `only ${stepsStarted} steps in 2 h: the queue stalls`);
for (const r of ["idle", "walk", "run", "stand_to_sit", "lie_down_to_sleep", "jump", "sit_swat", "stretch", "scruff_dangle"]) assert.ok(seen.has(r), `never played ${r}`);
for (const p of ["heart", "exclaim", "zzz"] as const) assert.ok(emitted.includes(p), `never emitted ${p}`);
console.log(`pet.check ok: ${stepsStarted} steps, rows ${[...seen].join(" ")}`);
