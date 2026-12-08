# Build "desKat" (repo and app id: `deskat`): a living pixel-art cat for macOS (then Windows)

You are building a desktop companion app: a small pixel-art cat that lives on my screen, walks on my Dock and my windows, plays with my cursor and toys, has needs and a personality, and never gets in the way of my work. It must feel like a real little cat living inside my computer, not a looping GIF.

Read this whole spec before writing code. If anything is ambiguous or contradicts itself, stop and ask me. Do not silently pick an interpretation. Check current Tauri v2, PixiJS v8 and Rust crate APIs in their docs before using them; do not rely on memory.

---

## 1. Platform and stack

| Decision | Value |
|---|---|
| First platform | macOS 13+ (Apple Silicon and Intel), Retina aware |
| Second platform | Windows 10/11, as a v2 port |
| Stack | Tauri v2 (Rust backend) + TypeScript + PixiJS v8 for rendering |
| OS isolation | All OS-specific code lives behind a Rust `PlatformAdapter` trait. The Windows port must be a new adapter implementation, not a rewrite. |

`PlatformAdapter` must expose at least:
- `monitors()`: bounds, scale factor, work area (screen minus Dock/menu bar, later taskbar)
- `list_windows()`: visible windows with bounds, z-order, owner app, minimized, full-screen flag
- `cursor_position()`
- `set_click_through(window, bool)`
- `input_activity()`: a stream of keystroke and mouse-activity counts only (see privacy rule)
- `camera_or_mic_in_use()`
- `permission_status(kind)` and `request_permission(kind)` for Screen Recording / Accessibility / Input Monitoring

## 2. The overlay window (non-negotiable rules)

1. Transparent, borderless, no shadow, always on top, visible on all Spaces.
2. No Dock icon and no app-switcher entry (macOS accessory activation policy; later: skip taskbar on Windows).
3. Never takes keyboard focus, never activates, never steals clicks.
4. Click-through everywhere except on the opaque pixels of the cat and its toys. Implement by polling the cursor (about 60 Hz) and hit-testing it against the current frame's alpha mask, then toggling click-through. A click 2 px outside the cat's silhouette must reach the app underneath.
5. One overlay window per monitor (or one spanning window if it proves reliable); the cat moves between them seamlessly.
6. Performance budget: under 2% average CPU on an M1 while idle or sleeping, under 80 MB RAM. Render at 60 fps while moving; drop to a low frame rate or pause rendering while asleep or still.

## 3. Assets

### 3.1 Provided art (already generated, final)

All art is already produced by the generation pipeline (`pipeline/`, see `pipeline/README.md`) and lives in `assets/`. Treat `assets/` as read-only input: the app never edits it.

| Folder | Content |
|---|---|
| `assets/characters/iris/` | The cat. 28 animations, one transparent PNG row each (`animations/<id>.png`), 6 frames per row, 181x181 px cells, facing right. Also `iris_atlas.png` (all rows stacked, row index = `atlasRow`), `manifest.json`, `palette.json`, `previews/*.gif`. |
| `assets/objects/` | Props at the same pixel scale: `yarn` (3 rotation frames), `box` (`box_back` + `box_front` layers), `bowl` (full, empty), `sock`, `pen`, `mug`. Has `manifest.json`. |
| `assets/effects/` | `heart`, `exclaim` ("!"), `dust`. Has `manifest.json`. |

Alignment is already done by the pipeline: grounded animations put the paws on `baselineY = 160`, every frame centres the body on `centerX = 90`. Exceptions, given by each animation's `anchor`: `hang` and `scruff_dangle` are top-anchored, `climb` is centred, `peek` sits on the bottom edge of the cell.

Left-facing animations are produced by horizontal mirroring.

The 28 animations and their playback type **in the app** (this table is authoritative; where `assets/characters/iris/manifest.json` disagrees, the app's `animations.json` overrides it):

| Id | Type | Anchor | Notes |
|---|---|---|---|
| `idle` | loop | feet | standing, includes a blink |
| `walk` | loop | feet | |
| `run` | loop | feet | gallop |
| `stand_to_sit` | one-shot | feet | play reversed for `sit_to_stand`; last frame = `sit` pose |
| `lie_down_to_sleep` | one-shot | feet | ends curled and asleep; last frames = `sleep` loop |
| `jump` | one-shot | feet | crouch, take-off, airborne, landing |
| `sit_swat` | **one-shot** | feet | asset manifest says `loop: true`: override to one-shot |
| `stretch` | **one-shot** | feet | play bow, eyes closed; asset manifest says `loop: true`: override to one-shot |
| `groom` | loop | feet | |
| `loaf` | loop | feet | |
| `knead` | loop | feet | |
| `tail_chase` | one-shot | feet | add a dizzy wobble in code at the end |
| `belly_up` | one-shot | feet | |
| `stalk` | loop | feet | |
| `pounce` | one-shot | feet | |
| `bat_cursor` | loop | feet | |
| `head_track` | one-shot | feet | |
| `hang` | loop | top | hanging from a ledge by the front paws |
| `climb` | loop | center | |
| `peek` | one-shot | bottom edge | |
| `knock_off` | one-shot | feet | |
| `scruff_dangle` | loop | top | |
| `annoyed` | one-shot | feet | with the `exclaim` effect |
| `purr` | loop | feet | with `heart` effects |
| `eat` | loop | feet | with the `bowl` object |
| `sit_in_box` | loop | feet | draw `box_back`, then the cat, then `box_front` |
| `startle` | one-shot | feet | |
| `zoomies` | loop | feet | with `dust` effects |

Derived poses, built in the app manifest from existing frames (no new art): `sit` (last frame of `stand_to_sit`, held), `sit_to_stand` (`stand_to_sit` reversed), `sleep` (last frames of `lie_down_to_sleep`, looped).

### 3.2 Asset build script (build this first)

The art is already sliced, background-free and aligned, so no grid detection or background removal is needed. Write a standalone script (Python or Node, your choice) that reads `assets/` and produces the runtime data:

1. Reads `assets/characters/iris/manifest.json` and each `animations/<id>.png`; checks every row is 6 frames of 181x181.
2. Checks alignment and reports any frame that breaks it: paws off `baselineY` for feet-anchored animations, body centre off `centerX`, or a jump in bounding box between consecutive frames of a loop.
3. Generates **per-frame alpha masks** (bitmask or hull) for hit-testing, for the cat and for the objects and effects.
4. Exports a packed atlas PNG + JSON (frame rects, anchors, masks) for PixiJS, or reuses `iris_atlas.png` if its layout is enough.
5. Prints a report: frames found per animation, any frame with suspicious alpha (holes in the outline, leftover semi-transparent or halo pixels).

The same script must accept a new row dropped into `assets/characters/iris/animations/` (same cell size, 6 frames, facing right, transparent PNG), so a new move needs no code change.

Scaling is integer and nearest-neighbor only, in logical points (on Retina, 1x already draws each art pixel as 2x2 physical pixels). The cat's on-screen size is a user setting from 1x to 3x (default 1x: about 133x114 pt for the standing cat). Never scale below 1x: if the cat is too big at 1x, the fix is smaller art, not fractional scaling.

### 3.3 Data-driven animation manifest

All animations are declared in the app's `animations.json`. Adding a new move must require **zero code changes**: drop a PNG row in, add a manifest entry, done.

`assets/characters/iris/manifest.json` only gives `file`, `atlasRow`, `frames`, `fps`, `loop` and `anchor`. The app's `animations.json` references those rows and adds everything the engine needs. Each entry has:
- `id`
- `source`: an asset row (`iris/<id>`, optional frame subset or reversed), or a **derived recipe** built from existing frames (hold, reverse, slice of frames, speed change, mirror, offset, bob, squash and stretch, rotate, clipping, particles)
- `frames`, and `fps` or **per-frame durations** (for example a longer hold on a blink or on a landing frame)
- `loop | one_shot` (overrides the asset manifest, see the table in 3.1)
- `mirrorable`
- `anchor` (`feet`, `top`, `center`, `bottom_edge`, from 3.1)
- frame `events`: at least `take_off` and `land` on `jump` and `pounce`, `swat_hit` on `sit_swat`, `bat_cursor` and `knock_off`, `asleep` on `lie_down_to_sleep`. Pick the frame numbers by looking at the rows (`previews/*.gif`).
- allowed `transitions`
- `effects`: attached effects and props (for example `heart` on `purr`, `dust` on `zoomies`, `box` layers on `sit_in_box`)
- the hit-test mask reference produced by the build script (3.2)

All 28 animations have real art. The derived recipes are used for derived poses (`sit`, `sit_to_stand`, `sleep`) and for code-side polish (dizzy wobble after `tail_chase`, landing squash, breathing scale while asleep, head bob, hang swing).

## 4. The cat's brain

### 4.1 Architecture

- **Behavior selector (utility AI):** every decision tick, score each available behavior from needs, personality, time of day and context (cursor nearby, toy present, platform under it), add randomness, pick the best. Never repeat the same non-loop behavior twice in a row.
- **Behaviors are small state machines** over animations (for example `nap` = walk to a spot, `lie_down_to_sleep`, `sleep` loop, wake, `stretch`).
- **Interrupts:** user events (drag, click, petting) and world events (platform disappears) preempt the current behavior with priorities.

### 4.2 Smooth, natural motion

1. Never snap between poses. Route every pose change through a **transition graph** (for example walking to sleeping goes walk, stop, `stand_to_sit`, `lie_down_to_sleep`). Finish one-shots unless a higher-priority interrupt arrives.
2. Movement uses velocity and acceleration with ease-in/ease-out; walking speed varies slightly per walk. Animation playback speed matches ground speed (no foot sliding).
3. Turning around includes a brief pause before mirroring.
4. Jumps follow real parabolic arcs with gravity; the `take_off` and `land` frame events sync to the physics; landing gets a short squash.
5. Idle micro-variety: random blinks, pauses, look-arounds, so standing still never looks frozen.

### 4.3 Needs (0 to 100, all persisted)

| Need | Drains / rises when | Effect |
|---|---|---|
| Energy | drains with running, play, zoomies; refills sleeping | low: naps, slower walk; high: zoomies more likely |
| Hunger | rises over time | high: walks toward the cursor, meows (if sound on), rubs; fed via menu |
| Affection | rises with petting; drains when ignored | low: seeks attention, sits near the cursor; high: purrs more, belly-up more |
| Playfulness | rises when idle | high: cursor hunts, toy play, zoomies |

Keep it gentle: needs never drive the cat into a sad or broken state. Offline time on relaunch applies capped decay.

### 4.4 Personality

Four traits from 0 to 1: **lazy, curious, clingy, chaotic**. They bias behavior scores (lazy naps more, curious explores windows and screen edges, clingy follows the cursor, chaotic does zoomies and knocks things off).
- First launch: traits are rolled randomly.
- Settings: sliders to set each trait by hand, named presets (for example "Couch potato", "Explorer", "Velcro cat", "Little gremlin"), and a "Re-roll" button.

### 4.5 Day/night rhythm

Use the local clock: sleepy early afternoon and late night, most active at dusk and early morning, like a real cat.

### 4.6 Persistence

Save needs, traits, position/monitor and last-seen time to a JSON file in the app data directory. Restore on launch.

## 5. The world the cat lives in

### 5.1 Platforms

Walkable surfaces, refreshed about 4 times per second:
1. The top edge of the Dock (when hidden, the bottom of the screen).
2. The bottom of each screen.
3. The **top edges of visible windows** (title bars), respecting z-order so the cat never walks on a hidden edge.

Rules:
- If the window under the cat moves, the cat rides along. If it is minimized or closed, the cat falls with a startled scramble and lands on its feet on the next platform below.
- The cat jumps between platforms when reachable, and **hangs from and climbs** window edges.
- It sometimes hides past a screen edge and **peeks** back in.
- If window-list permission is denied, degrade gracefully to Dock + screen bottoms and explain once in Settings.

### 5.2 Multi-monitor

The cat walks and jumps across all monitors, handles gaps and different scale factors, and never gets lost offscreen (if it does, it walks back in).

### 5.3 Objects and toys

All objects use the sprites in `assets/objects/`; effects use `assets/effects/`.
- **Knick-knacks:** small objects (`pen`, `mug`, `sock`) spawned on ledges; the cat pushes them off with `knock_off`, they fall with physics and vanish, the cat watches them go. Never touch real desktop icons, files or windows.
- **Yarn ball:** thrown from the menu or flicked with the mouse; gravity, bounce, friction and rolling on platforms (the 3 `yarn` frames rotate with the roll); the cat chases, bats and pounces on it.
- **Cardboard box:** appears occasionally or from the menu; the cat feels compelled to go sit in it (`sit_in_box`, between `box_back` and `box_front`), peeks out, may nap inside.
- **Food bowl:** appears when I click Feed; the cat runs over and eats; the bowl switches to its empty frame, then disappears.

## 6. Interactions with me

| Input | Reaction |
|---|---|
| Single click on the cat | Looks at me, small startle or chirp, varied each time |
| Spam click (4+ clicks within 2 s) | `annoyed`, walks away; affection drops a little |
| Petting (hover and stroke back and forth over the cat) | `purr`, slow blink, hearts; sometimes rolls `belly_up`. Petting the belly can be a trap: it grabs and bats the cursor |
| Drag (mouse down + move) | Picked up by the scruff: `scruff_dangle` with pendulum sway driven by cursor velocity. On release it falls with gravity, twists, lands on its feet on the platform below |
| Cursor near a sitting cat | `head_track`: follows the cursor |
| Cursor passes close | `bat_cursor` |
| Cursor still 1 to 3 s within range | `stalk`, rear wiggle, `pounce` (more likely with high playfulness) |
| Laser pointer mode (menu toggle) | A red dot follows my cursor; the cat chases it nonstop; auto-ends after a few minutes with a tired cat |
| Typing activity | Steady typing: sits and watches. Idle 5+ min: gets sleepy and naps. Sudden burst: `startle` |

**Privacy rule for typing reactions:** read activity counts only (events per second). Never record, store or log which keys were pressed. If Input Monitoring permission is denied, the feature switches off silently.

## 7. Never interrupt my work

1. **Full-screen apps** (video, slides, games): the cat walks away and naps out of sight until full-screen ends.
2. **Meetings:** while the camera or microphone is in use, the cat stays still (sleeps) and all sound is muted.
3. Focus, clicks and performance rules from section 2 always apply.

## 8. Controls

### 8.1 Menu bar icon

Feed, Throw yarn ball, Bring box, Laser pointer on/off, Summon cat (to the cursor's screen), Nap now, Pause (hide), Settings, Quit.

### 8.2 Settings window

- Cat size (integer scale 1x to 3x, default 1x) and movement speed
- Personality: four sliders, presets, Re-roll
- Needs on/off
- Feature toggles: cursor games, window walking, typing reactions, multi-monitor, knick-knacks
- Sound on/off + volume
- Permissions status with buttons to open the right System Settings pane
- Launch at login
- Reset cat (clears saved state)

### 8.3 Sound

Off by default. Soft purr loop, meow, chirp, hiss. Muted automatically in meetings and full-screen. Ship named sound slots with silent placeholders and list the files I need to supply.

## 9. Build plan: phased milestones

Build in this order. Each milestone must be runnable on its own. After each one, give me a short manual test checklist and **stop and wait for my go** before starting the next.

| # | Milestone | Done when |
|---|---|---|
| M0 | Asset build script + `animations.json` | All 28 animations (168 frames) loaded from `assets/`, alignment report clean (no jitter when looping any row), hit-test masks generated for the cat, objects and effects, `animations.json` complete with types (3.1), events, transitions and derived poses |
| M1 | Overlay on macOS | Cat idles and walks on the Dock top; clicks next to the cat reach the app below; no Dock icon; never steals focus; CPU and RAM within budget |
| M2 | Brain | Utility selector, transition graph, jump physics, needs, personality, day/night, sleep on the Dock, persistence across relaunch; all transitions smooth |
| M3 | Interactions | Click, spam click, petting, drag and drop, head track, bat, stalk and pounce, laser pointer, typing reactions with the privacy rule |
| M4 | World | Window-top platforms, riding and falling, hang and climb, peek, knick-knacks, yarn ball, box, feeding, multi-monitor |
| M5 | Polish | Full-screen and meeting rules, menu bar, settings window, sound, perf budget verified, adding a new move (a new PNG row + a manifest entry) or swapping an existing row for new art proven to need no code change |
| V2 | Windows port | New `PlatformAdapter` for Windows: taskbar instead of Dock, window enumeration, click-through, input activity, camera/mic detection; feature parity |

## 10. What "done" feels like

Leave it running for an hour while I work: the cat is never in the way, never repeats itself mechanically, reacts believably when I touch it, sleeps when it is tired, gets restless when ignored, and at least once makes me smile without my doing anything.
