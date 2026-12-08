# Fluidity: why the cat feels less smooth, and the fix plan

Status: analysis done, plan not implemented yet.

## Context

A simpler desktop pet built straight from the original sprite sheet (`pipeline/reference/iris.png`,
8 rows × 6 frames, one short prompt) looks more fluid than desKat. The code is not the main cause:
the art and a few tuning choices are.

## Analysis

### 1. The pipeline-regenerated rows are less consistent than the original sheet (main cause)

The original sheet's walk cycle (row 2) is clean: the legs alternate every frame and the head and
tail stay stable. Our `assets/characters/iris/animations/walk.png` was redrawn by the pipeline and
is uneven:

- Frames 0–2 are nearly the same pose, so the cat looks like it slides.
- Frame 3 drops the head by about 20 px.
- Frame 5 suddenly raises the tail.

No playback logic can smooth this out.

The same problem shows up across the 28 rows. They were generated one by one, so poses don't line
up between animations:

- `sit` (last frame of `stand_to_sit`) faces the viewer, but `sit_swat`, `tail_chase` and `dizzy`
  end side-on.
- `zoomies` frame 1 is a braking pose in the middle of the gallop.
- `knead` frame 2 is a lying crouch in the middle of a sitting loop.
- `hang` frame 3 switches to a side view.
- `sit_in_box` frame 4 pops.

These were all flagged during M0, in the `animations.json` authoring report.

### 2. Walk and run are slow and step at a low frame rate

- `walk` and `run` play at 8 fps (125 ms per frame).
- The walk's cruise speed is `STRIDE.walk (5 art px) × 8 fps` = 40 art px/s
  (`src/overlay/clips.ts`, `src/overlay/cat.ts`).
- At native size (1 art px = 1 physical px, about 0.5 pt on Retina), that's about 20 pt/s: a slow
  crawl that changes frame only 8 times a second.

### 3. Many small pauses add up

Each of these is correct on its own, but each adds a stop the user can see:

- Every pose change goes through the transition graph.
- The cat pauses 250–550 ms before turning.
- Walks start and end on the walk frame that best matches the idle pose (whole gait cycles).
- The brain re-decides every 1–2 s and pauses 0.3–0.9 s after each behaviour.

A naive pet that loops walk at constant speed reads as more fluid even though it does less.

### 4. The cat's size drifts between animations

Measured from the generated masks: silhouette area of each row relative to `idle` frame 0. A pose
legitimately changes the area: curling up shrinks it, stretching out grows it, maybe ±20%. Beyond
that, the cat itself was drawn at a different scale.

| Row | Area / idle | Read |
|---|---|---|
| climb | 0.46–0.49 | drawn about 30% smaller (linear) |
| scruff_dangle | 0.53–0.66 | drawn smaller |
| hang | 0.57–0.62 | drawn smaller |
| stalk | 0.58–0.65 | drawn smaller (a crouch explains only part of it) |
| zoomies | 0.64–0.83 | smaller |
| sit_swat | 1.16–1.35 | drawn bigger |
| purr, bat_cursor, knock_off, groom | 1.12–1.28 | bigger |
| idle, run, loaf, annoyed, belly_up | 0.93–1.12 | consistent |

`peek` (0.16–0.78) and `sit_in_box` are cropped by design, so they're excluded.

So when the cat goes from `sit` to `sit_swat` it grows, and when it's picked up it shrinks. The eye
reads this as a glitch even if every frame on its own looks good.

## Requirement: the cat keeps its proportions

Every frame of every animation must show the same cat at the same scale: same head size, eye size,
leg length and body length as the reference (`pipeline/reference/iris.png`). The pose changes; the
cat doesn't.

### How to check it

1. **Automatic, in `scripts/build-assets.ts`:**
   - Compute a scale estimate per frame. The best is the **head**: the width of the head region
     (the topmost opaque blob above the shoulders), or the distance between the two eyes, found as
     the darkest-green palette pixels from `palette.json`. Both stay constant whatever the pose.
   - Fallback: silhouette area relative to `idle`, with a band per pose family. Standing,
     sitting and lying: ±15%. Airborne and stretched: ±25%.
   - Warn for any row whose median scale is more than 8% off `idle`. Exempt rows flagged
     `"cropped": true` (peek, sit_in_box).
2. **Visual onion skin:** a contact sheet that draws every row's frame 0 over `idle` frame 0 at 50%
   opacity, with the feet aligned. Size drift is obvious at a glance. Write it to
   `public/generated/proportions.png`.
3. **When generating new art (`pipeline/`):** always pass the reference sheet, generate the whole
   set in one batch or one sheet, and reject a row that fails check 1 before export.

### How to fix the rows that fail

- Prefer regenerating them at the reference scale, or using the original rows (plan step 1).
- As a stopgap only: rescale the frame by an integer ratio in the pipeline. The app must never scale
  by a fractional amount (PLAN §3.2). Non-integer rescaling of pixel art blurs or distorts it, so
  regenerating is the real fix.

## Plan

Each step can be checked on its own: run the app and compare against the reference pet.

1. **Swap in the original rows (data only, no code).** Copy the 8 original rows from
   `pipeline/reference/original_frames/<id>/1..6.png` (idle, walk, run, stand_to_sit,
   lie_down_to_sleep, jump, sit_swat, stretch) into `assets/characters/iris/animations/<id>.png`.
   Each must be a 6×181×181 strip, paws on `baselineY=160`, body centred on `centerX=90`, facing
   right. Rebuild the strips with a small script that pastes the frames side by side, using the
   pipeline's alignment (`pipeline/export.py` / `meta.json`) so the paws sit on the baseline.
   - Check: `pnpm assets` reports no new alignment warnings, and `scripts/newmove.check.ts` passes
     (swapping a row is a supported, no-code change).
   - Then re-pick the frames in `src/data/animations.json` that depend on the art: event frames
     (`take_off`/`land` on jump, `swat_hit` on sit_swat, `asleep` on lie_down_to_sleep), the
     `sleep` loop frames, `idle` durations (blink frames), and the duplicate-last-frame trims
     (`source.frames`).
2. **Retune walk and run.**
   - Raise `walk` to 10–12 fps and `run` to about 12 fps in `animations.json`.
   - Measure the real stride (ground distance per frame) from the planted paw in the new rows, and
     set `STRIDE` in `src/overlay/clips.ts`.
   - Check: no visible foot sliding at 1x, 2x and 3x, and walking speed looks natural (about
     40–60 pt/s at 1x on Retina).
3. **Shorten the pauses.**
   - Turn pause 250–550 ms → about 120–250 ms.
   - Pause after a behaviour 0.3–0.9 s → 0.1–0.4 s.
   - Keep walks aligned to whole gait cycles, but allow stopping on any of the 2 frames closest to
     the idle pose, not just one.
   - Check: wander → idle → wander has no visible freeze longer than about 0.3 s.
4. **Fix the pose mismatches that remain in the regenerated rows.** Re-generate or drop the frames
   listed in the analysis (zoomies f1, knead f2, hang f3, sit_in_box f4, the side-on sit endings),
   or trim them with `source.frames` in `animations.json`.
   - Check: loop each row in the viewer (`viewer.html`, `DESKAT_VIEWER=1` in debug builds), with
     no pops.
5. **Proportions check.** Add the head-scale and area check and the onion-skin sheet to
   `scripts/build-assets.ts`, and fix or regenerate every row flagged in section 4. Check:
   `pnpm assets` has no proportion warnings, and the onion skin shows one consistent cat.
6. **A/B check.** Run desKat and the reference pet side by side for 2 minutes and note any
   remaining stutter (frame, animation, moment).

## Base product: the simplification

Decision pending: this cuts the scope of PLAN.md (28 animations, M4 world features).

### Rules of thumb

- **Consistency comes first.** 6 even frames beat 12 uneven ones. Every move should come from one
  sheet drawn together, in the same style and proportions (see section 4), so the end and start
  poses line up.
- **Extra frames only for continuous cycles.** Walk and run are on screen most of the time, so 8
  frames each, the classic count for a walk cycle, is worth it. Everything else stays at 6 or fewer;
  a pose held a bit longer often reads better than more frames.
- **Every move must connect to a shared base pose** (stand, sit or lie). That keeps the transition
  graph small and free of pops.
- **The code fills the gaps:** a constant speed matched to the stride, slight bob and breathing,
  squash on landing, and short pauses only.

### Recommended core set (12 moves)

| Move | Frames | Covers | Art source |
|---|---|---|---|
| idle (with blink) | 6 | standing still | original sheet |
| walk | 8 | moving around | original (6) for now; redraw at 8 |
| run | 8 | cursor chase, zoomies | original (6) for now; redraw at 8 |
| stand_to_sit (reversed for standing up) | 6 | sitting pose | original sheet |
| lie_down_to_sleep, plus a sleep loop | 6 | napping on the Dock | original sheet |
| stretch | 6 | waking up | original sheet |
| jump | 6 | platforms, pounce | original sheet |
| sit_swat | 6 | playing, batting the cursor or yarn | original sheet |
| groom | 6 | idle variety | new, same style |
| startle | 4–6 | click reaction, falls | new, same style |
| scruff_dangle | 4 | being dragged | new, same style |
| purr (sitting, eyes half-closed) | 4 | petting, with hearts | new, same style |

This covers everything the reference prompt asks for: walk, run, jump, sleep on the taskbar/Dock,
stretch, play, chase the cursor, react to clicks. It adds petting and dragging, which make it feel
alive. The first 8 rows already exist, consistent, in the original sheet; only 4 more need drawing
in the same style and at the same scale.

Variable frame counts: the asset contract currently requires exactly 6 frames per row (the
`scripts/build-assets.ts` checks; manifest `frames`). 8-frame walk and run rows need the build script
to accept the manifest's `frames` value per row. The runtime already reads frame counts from the
data.

### Defer until the core feels perfect

- Animations: knead, loaf, belly_up, tail_chase, stalk, bat_cursor (use sit_swat), head_track,
  hang, climb, peek, knock_off, sit_in_box, eat, zoomies (use run), annoyed (use startle).
- World features: keep the Dock, screen bottoms and window tops. Defer hanging and climbing,
  peeking, the box, knick-knacks and multi-monitor jumps. They multiply transitions and the chances
  of a pop.

### How to apply it without deleting work

1. Remove the deferred entries from `src/data/animations.json` (keep their PNGs in `assets/`).
   Repoint any interaction that used a deferred move at its core replacement:
   - bat_cursor and knock_off → sit_swat
   - annoyed → startle
   - zoomies → run
   - stalk → a crouch before jump; if needed, a derived pose made from jump frame 0
2. Turn the deferred behaviors and world features off with a single "core mode" switch in the
   brain/behavior registry, not by deleting code, so they can come back one at a time once the art
   for them passes the proportion check.
3. Order: plan steps 1 to 3 (original rows, tuning, shorter pauses), then apply the core set, then
   draw the 4 new rows and the 8-frame walk and run.

## Out of scope here

- Performance (CPU and memory budget): handled in M5.
- Changing the size unit: the user chose native size (1 art px = 1 physical px).
