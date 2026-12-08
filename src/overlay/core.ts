// Base-product "core mode" (docs/FLUIDITY.md, "Base product: the simplification"). One switch: with
// CORE on, the cat only plays the core animations and runs the core behaviors. Deferred code stays
// registered; it is filtered out here (brain.ts registry/interrupts, player.ts path finding) and the
// few calls that used a deferred move are repointed at their core replacement (grep `CORE`).
// Bring a move back by adding its id to CORE_ANIMS (art passed the proportion check) / dropping it
// from OFF_BEHAVIORS.
import type { Settings } from "../types/ipc";

export const CORE = true;

/** Animations the cat may play in core mode. Everything else is unreachable (path finder) and refused. */
export const CORE_ANIMS: ReadonlySet<string> = new Set([
  "idle", "walk", "run", "stand_to_sit", "sit", "sit_to_stand", "lie_down_to_sleep", "sleep",
  "stretch", "jump", "sit_swat", "groom", "startle", "scruff_dangle", "purr",
]);

/** Behaviors (autonomous or interrupt) switched off in core mode. */
export const OFF_BEHAVIORS: ReadonlySet<string> = new Set([
  "knead", "zoomies", "tail_chase", "hop", "variety", // M2: deferred art (zoomies -> wander's run)
  "peek", "knock_off", "box", // M4: peeking, knick-knacks, the box
]);

export const animOn = (id: string) => !CORE || CORE_ANIMS.has(id);
export const behaviorOn = (id: string) => !CORE || !OFF_BEHAVIORS.has(id);

/** Core: the cat stays on the primary monitor (no multi-monitor jumps), whatever the settings say. */
export const coreSettings = (s: Settings): Settings => (CORE ? { ...s, features: { ...s.features, multiMonitor: false } } : s);
