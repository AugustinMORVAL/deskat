# Motion: how desKat moves, why, and what art it still needs

Replaces `docs/FLUIDITY.md` (Dec 2026). What it covers:

- the comparison with the simpler "manager" pet that looked more fluid,
- what was taken from it,
- the art still needed to match it,
- the proportions rule that every frame must follow.

## 1. Comparison with the manager pet

The manager (`manager-v1`, a Python + PySide6 pet in about 870 lines) was built from one short prompt
and the original sheet (`pipeline/reference/iris.png`). It looked more fluid and more alive than
desKat, though it is heavier to run.

| | desKat | Manager |
|---|---|---|
| Stack | Tauri v2 (Rust) + TypeScript + PixiJS v8 | Python + PySide6, one file |
| Size | ~3k lines of TypeScript + Rust backend + art pipeline | ~870 lines |
| Rendering | Crisp pixels (integer scale), draws only when something changes | Smoothed scaling (slightly blurred), constant 60 Hz |
| CPU / RAM on macOS | Target under 2% and under 80 MB | Measured 5–7% CPU, ~117 MB |
| Window | Overlays with click-through outside the cat's opaque pixels (mask hit-test) | A small window that moves with the cat |
| Behaviour | Utility AI (needs, traits, scored behaviours), transition graph | A weighted random choice and a queue of steps |
| World | Dock, window tops, full-screen and meeting rules | The bottom of the screen only |
| Art | The generated cat (`assets/`, `pipeline/`) | The original sheet, cut cleanly |

What made the manager look better, in order of impact:

1. **Art and cutting.** Its frames come from one consistent sheet and keep the sheet's placement:
   body sway, head moves, and a gallop that leaves the ground. Re-centring each frame cancels all of that.
2. **No gaps.** The next actions are queued in advance, so the cat never stands frozen between them.
3. **Short pose changes.** It plays parts of rows (lying down: three sit frames, then the sleep frames)
   instead of whole clips through a graph.
4. **Direct reactions.** Wave the cursor and it gets an "!", then runs after it and jumps at it.
   A click gives a heart, then a hop or a swat. Dragging and letting go throws it.
5. **Lively idle.** A random hold, a blink 80% of the time, a glance 40% of the time. It never repeats exactly.

## 2. What desKat took from it (done)

| Change | Where |
|---|---|
| The brain chains straight into the next behaviour (no pause between behaviours) | `brain.ts` `update` |
| Short pose changes: `stand_to_lie`, `wake_up`, `sit_up` (partial clips of the same rows) | `animations.json`, `core.ts` |
| Varied idle: `vary` on loops (random hold, optional blink and glance spans) | `animations.json`, `player.ts`, `scripts/vary.check.ts` |
| The chase: waving the cursor builds interest, then "!" and a chase that follows the cursor, ending in a jump at it if it is above, or a pounce or swat | `interact.ts`, `behaviors-m3.ts` (`M3.chase`) |
| Clicks: a heart, then a hop, swat or chirp. Asleep: startle, then stretch. Four quick clicks: "!", it runs off | `behaviors-m3.ts` |
| Petting also starts when the cursor rests 0.8 s on the cat (not only from strokes) | `interact.ts` |
| Throw: on release it flies with the hand's speed and bounces off the screen edges | `interact.ts` `drop`, `cat.ts` `fall(vx, vy)`, `bounds` |
| Instant turn when a walk starts the other way | `cat.ts` `walkTo` |
| Zoomies and hop back, on the run and jump rows | `behaviors.ts`, `core.ts` |
| A row cutter that moves each row as one block (keeps the drawn motion) | `scripts/originals.ts [sheet.png]` |

Measured in a 2-hour simulation with real needs drift: a rested cat moves about 42% of the time (the
manager about 35–40%). **Behaviour is no longer the gap. The art is.**

## 3. Current state

- **Art:** the generated cat (orange tabby) for all 28 rows. `pipeline/reference/iris.png` (the
  original sheet) is a reference only.
- **Core mode** (`src/overlay/core.ts`): plays only the animations whose art is good enough
  (`CORE_ANIMS`). The others stay registered and come back one at a time, by adding their id there.
- **Add-ons** (`Settings.addons`, all off by default, settings page "Add-ons"):
  - typing reactions,
  - laser pointer,
  - toys (food, yarn, box),
  - knick-knacks,
  - multi-monitor.

  Their tray items are greyed out while off. In core mode the box and knick-knacks use stand-ins:
  the cat sits behind the box, and uses `sit_swat` instead of `knock_off`.
- **Tuning knobs:**
  - `STRIDE` in `clips.ts`: walk 6, run 10 art px per frame (walk at 15 fps, run at 12). Measured on the generated rows;
    re-measure after any regeneration.
  - walk and run fps in `animations.json`.
  - chase trigger in `interact.ts`: `WAVE_*`, `INTEREST_*`.
  - throw cap in `interact.ts`: `THROW_MAX_ART`.

## 4. Why it is still less fluid: the generated rows

| Row | Problem |
|---|---|
| walk | Frames 0–4 are nearly the same pose: the cat slides. Its stride is short (5 art px), so the walk is slow (~30 pt/s, against the manager's 54) |
| run | All 6 frames are nearly identical, with no flight phase: no gallop. A 2 px code bob fakes it |
| stand_to_sit | Frame 3 curls the tail, and frame 5 faces the camera: sitting pops. `sit_swat`, `groom` and `purr` start side-on |
| jump | Mixed scales between frames |
| zoomies f1, knead f2, hang f3, sit_in_box f4 | A single frame that breaks the loop |
| many rows | Drawn at the wrong scale (section 6) |

This cannot be fixed by cutting the rows differently. Only the exported rows exist
(`pipeline/work/` is gitignored and empty), and their frames were already re-centred one by one when
exported, so the motion drawn in the sheet is lost. **The rows must be regenerated.**

## 5. What to generate

### Sheet A: the 8 core rows (the priority)

- **Layout:** one image, laid out exactly like `pipeline/reference/iris.png`.
  - 8 rows × 6 cells of 181 px.
  - Rows in this order: idle, walk, run, stand_to_sit, lie_down_to_sleep, jump, sit_swat, stretch.
  - Cat facing right, one scale for every frame.
  - Near-black background.
- **Generate the whole sheet in one image, not row by row,** so poses and scale line up.
- **Install:** `pnpm exec tsx scripts/originals.ts path/to/sheet.png`, then `pnpm assets`.
  Then re-pick the event frames in `animations.json` (jump `take_off`/`land`, sit_swat `swat_hit`,
  lie_down `asleep`, the sleep loop frames, the idle `vary` spans) and re-measure `STRIDE`.

| Row | Requirement |
|---|---|
| idle | f0 neutral, a blink, a head glance. Ends where it starts |
| walk | Legs alternate every frame, head and tail steady. 8 frames is better than 6 (the build script then has to accept the manifest's frame count) |
| run | A real gallop: gather, push, flight (all paws off the ground, the body higher), gather |
| stand_to_sit | Side view the whole way. The last frame is the same side-on sit that sit_swat, groom and purr start from |
| lie_down_to_sleep | From the sit to curled and asleep. Frames 4 and 5 breathe (a subtle difference) |
| jump | Crouch, take-off, airborne stretch, landing, recover. Same scale throughout |
| sit_swat | Starts and ends on the sit |
| stretch | Starts and ends on the standing idle pose |

### Sheet B: the extra core moves (same scale as sheet A)

groom, purr (sitting, eyes half-closed), startle, scruff_dangle (top-anchored). Each starts and ends
on the shared sit or stand pose. All four are currently drawn at 54–79% of idle's scale.

### Later, for the add-ons (only if you use them)

stalk, pounce, bat_cursor, head_track, loaf, belly_up, eat, sit_in_box, knock_off, hang, climb, peek,
zoomies, tail_chase, annoyed, knead. Same rules. Each one comes back by adding its id to `CORE_ANIMS`
once it passes the proportions check.

### The pipeline

`grid.py build` now aligns each row as a block: one horizontal shift per row, taken from frame 0.
Before, it re-centred every frame on its own, and that erased the drawn motion. The vertical
alignment modes are unchanged; the `rows` mode keeps run's flight height. The prompts for walk,
stand_to_sit and sit_swat were fixed: the walk's tail no longer pops, and the sits stay side-on.
Rows are 6 frames (3×2 grids). An 8-frame walk or run would need a pipeline change.

## 5b. Runbook on the GPU machine

1. **Setup.**
   - `git pull`, then `pnpm install`.
   - ComfyUI with the Qwen image-edit workflow running at `http://127.0.0.1:8188` (`../comfyui`, see
     `pipeline/README.md`).
   - The pipeline's Python venv in `pipeline/.venv` (`numpy`, `scipy`, `pillow`).
2. **Regenerate the weak core rows** first: walk, run, stand_to_sit, jump. Then idle,
   lie_down_to_sleep, sit_swat and stretch, so the whole set matches. For each move, from `pipeline/`:

   ```
   .venv/bin/python grid.py gen walk --n 6     # more candidates for walk and run
   .venv/bin/python grid.py sheet walk         # look at work/cat/contact_sheets/walk.png
   .venv/bin/python grid.py pick walk 3        # or per frame: 3,3,1,3,3,3
   .venv/bin/python grid.py build walk         # row-aligned; preview GIF in work/cat/previews/
   ```

   Or regenerate all 8: `.venv/bin/python grid.py all originals --n 4`. Then
   `.venv/bin/python export.py`.

   What to reject when picking:
   - a walk whose legs don't change between frames,
   - a run with no frame where all four paws are off the ground,
   - any frame facing the camera,
   - any frame drawn smaller or bigger than the others.
3. **Check:** `pnpm assets`.
   - No proportion warnings for the new rows.
   - Look at the onion skin `public/generated/proportions.png`.
   - Loop each row in the viewer (`viewer.html`; `DESKAT_VIEWER=1` with `pnpm tauri dev`) and look for pops.
4. **Retune the data** for the new art:
   - In `src/data/animations.json`: jump `take_off`/`land`, sit_swat `swat_hit`, lie_down
     `asleep`, the `sleep` loop frames, the idle source frames and `vary` spans (blink and glance
     frames), and the `stand_to_lie` / `wake_up` / `sit_up` frame picks.
   - Measure `STRIDE` (walk, run) in `src/overlay/clips.ts`: the ground distance per frame of the
     planted paw. Then set walk and run fps for about 40–60 pt/s.
   - If the new run has a drawn flight phase, remove its `bob` transform.
5. **Verify:** `for c in scripts/*.check.ts; do pnpm exec tsx $c; done`, then `pnpm build`.
6. **Run it** with `pnpm tauri dev` next to the manager for a few minutes. Note any stutter (which
   frame, which animation, at what moment).
7. **Sheet B:** groom, purr, startle, scruff_dangle with the same flow. Their plans are in
   `pipeline/config/moves.json`.
8. **Later, add-on moves:** regenerate one, pass `pnpm assets`, add its id to `CORE_ANIMS` in
   `src/overlay/core.ts`, then run the checks.

## 6. The rule: the cat keeps its proportions

Every frame of every animation shows the same cat at the same scale: same head size, eye size, leg
length and body length. The pose changes; the cat doesn't. A cat that grows when it sits down to swat,
or shrinks when it is picked up, reads as a glitch even when every frame looks good on its own.

How it is checked (`pnpm assets`, `scripts/build-assets.ts`):

- **Silhouette area per row compared with idle,** with a band per pose family:
  - standing, sitting and lying: ±15%,
  - airborne and stretched: ±25%.
  - Rows flagged `cropped` (peek, sit_in_box) are exempt.
- **Onion skin** `public/generated/proportions.png`: each row's frame 0 drawn over idle at 50%
  opacity, feet aligned. Drift shows at a glance.
- **Never rescale by a fractional amount, in the app or in the pipeline.** It blurs pixel art.
  Regenerate instead.

## 7. Checks

| Check | Covers |
|---|---|
| `scripts/core.check.ts` | Core poses reach each other through core poses only. Walks stop on the gait frames closest to idle. A 2000-tick simulation with every reaction and add-on: no gaps between behaviours, only core animations play |
| `scripts/brain.check.ts` | Transition paths (short pose changes), selection, needs, priorities |
| `scripts/vary.check.ts` | Idle optional spans show at their probabilities |
| `scripts/newmove.check.ts` | A new row plus one `animations.json` entry needs no code |
| `pnpm assets` | Alignment, proportions, `animations.json` validation (including `vary`) |
