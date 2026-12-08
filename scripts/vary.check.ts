// Loop `vary` (idle: random hold, optional blink and look-away spans): `pnpm exec tsx scripts/vary.check.ts`.
import assert from "node:assert/strict";
import anims from "../src/data/animations.json";
import { Player, type PlayClip } from "../src/overlay/player";
import type { AnimationDef } from "../src/types/assets";

const def = (anims as { animations: AnimationDef[] }).animations.find((a) => a.id === "idle")!;
const clip: PlayClip = { id: "idle", def, durations: def.durations!, loop: true, events: def.durations!.map(() => []) };
const p = new Player(new Map([["idle", clip]]), "idle");
const seen = new Map<number, number>();
let cycles = 0; // re-rolls (a cycle that skips both spans just holds frame 0 longer: no visible change)
const spy = p as unknown as { roll: () => void };
const roll = spy.roll.bind(p);
spy.roll = () => (cycles++, roll());
let shown = p.frame; // what a render after each update would draw (skipped frames have 0 ms: never shown)
for (let i = 0; i < 400_000; i++) {
  p.update(10);
  if (p.frame !== shown) {
    shown = p.frame;
    seen.set(p.frame, (seen.get(p.frame) ?? 0) + 1);
  }
}
assert.ok(cycles > 500, `cycles ${cycles}`);
// Each optional span shows up in about `p` of the cycles (its first frame is on screen).
const rates = def.vary!.filter((v) => v.p !== undefined).map((v) => {
  const r = (seen.get(v.from) ?? 0) / cycles;
  assert.ok(Math.abs(r - v.p!) < 0.08, `span ${v.from}..${v.to}: shown in ${r.toFixed(2)} of cycles, want ${v.p}`);
  return `${v.from}..${v.to} ${r.toFixed(2)}`;
});
console.log(`vary.check ok: ${cycles} idle cycles, optional spans ${rates.join(", ")}`);
