// Base-product "core mode" (docs/MOTION.md, "Current state"). One switch: with
// CORE on, the cat only plays the core animations and runs the core behaviors. Deferred code stays
// registered; it is filtered out here (brain.ts registry/interrupts, player.ts path finding) and the
// few calls that used a deferred move are repointed at their core replacement (grep `CORE`).
// Bring a move back by adding its id to CORE_ANIMS (art passed the proportion check) / dropping it
// from OFF_BEHAVIORS.
export const CORE = true;

/** Animations the cat may play in core mode. Everything else is unreachable (path finder) and refused. */
export const CORE_ANIMS: ReadonlySet<string> = new Set([
  "idle", "walk", "run", "stand_to_sit", "sit", "sit_to_stand", "lie_down_to_sleep", "sleep",
  "stretch", "jump", "sit_swat", "groom", "startle", "scruff_dangle", "purr",
  "stand_to_lie", "wake_up", "sit_up", // short pose changes (partial clips of the rows above)
]);

/** Behaviors (autonomous or interrupt) switched off in core mode. */
export const OFF_BEHAVIORS: ReadonlySet<string> = new Set([
  "knead", "tail_chase", "variety", // M2: deferred art (zoomies and hop use run and jump)
  "peek", // M4: peeking (art deferred). Knick-knacks and the box are add-ons (Settings.addons), core-repointed.
]);

export const animOn = (id: string) => !CORE || CORE_ANIMS.has(id);
export const behaviorOn = (id: string) => !CORE || !OFF_BEHAVIORS.has(id);
