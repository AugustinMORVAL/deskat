// Overlay entry. The overlay on the primary monitor runs the simulation (brain, needs, body) and
// draws the cat; secondary overlays only render the DrawLists the primary sends them.
import animationsJson from "../data/animations.json";
import { loadSource, loadSprites } from "../sprites";
import { randomTraits, withDefaults } from "../settings/defaults";
import type { AnimationsFile } from "../types/assets";
import type { CursorPos, MenuAction, MonitorInfo, OverlayInfo, Settings } from "../types/ipc";
import { napNow } from "./behaviors";
import { initM4 } from "./behaviors-m4";
import { Brain, PRIORITY, type Ctx } from "./brain";
import { Cat } from "./cat";
import { buildClips } from "./clips";
import { host, inTauri } from "./host";
import { mountInteract } from "./interact";
import { NEEDS0, NEUTRAL, dayActivity, drift, offline, parseNeeds, type Needs } from "./needs";
import { CatRenderer, PAD } from "./render";
import { runSecondary } from "./secondary";
import { world } from "./world";

const SAVE_EVERY_MS = 30_000;
const SAVE_ON_DELTA = 5; // a need moved this much since the last save
const CURSOR_RECENT_MS = 15_000; // cursor counts as "around" this long after it last moved
const ATTENTION_PX = 250; // logical px: cursor this close = attention (affection rises)
const HIT_NEAR_PX = 300; // logical px: cursor this close to a hit region = its updates go out every frame (< Rust's CURSOR_NEAR_MIN, so the cursor is fresh here)
const HIT_FAR_MS = 200; // else at most this often

let info: OverlayInfo = await host.overlayInfo();
world.monitors = info.monitors;
if (info.monitor.primary) await runPrimary();
else await runSecondary(info);

async function runPrimary() {
  // ---------- settings (first launch: roll the personality and save it) ----------
  const loaded = await host.loadSettings();
  const traitsOk = (t: unknown) => !!t && ["lazy", "curious", "clingy", "chaotic"].every((k) => typeof (t as Record<string, unknown>)[k] === "number");
  let userSettings: Settings = withDefaults(loaded); // older/partial files get the missing fields
  if (!loaded || !traitsOk(loaded.traits)) {
    userSettings.traits = randomTraits(); // same roll as the settings window's Re-roll
    await host.saveSettings(userSettings);
  }
  let settings = userSettings;

  // ---------- assets ----------
  const sprites = await loadSprites();
  const file = animationsJson as AnimationsFile;
  const ch = sprites.characters[file.character]!;
  const atlas = await loadSource(ch.image);
  const lib = buildClips(file, sprites, atlas);
  const renderer = await CatRenderer.create(sprites, atlas);
  const cat = new Cat(lib);

  // ---------- restore (needs with capped offline decay, position on its monitor) ----------
  const saved = ((await host.loadState()) ?? {}) as { needs?: unknown; pos?: { x?: unknown; monitorId?: unknown }; lastSeen?: unknown };
  let needs: Needs = parseNeeds(saved.needs);
  if (typeof saved.lastSeen === "number") needs = offline(needs, Date.now() - saved.lastSeen);
  let monId = "";
  const place = (x: number, m: MonitorInfo) => {
    monId = settings.addons.multiMonitor ? m.id : world.primary().id;
    const mon = world.monitor(monId)!;
    cat.unit = settings.zoom / mon.scaleFactor;
    cat.x = Math.min(mon.frame.x + mon.frame.w - ch.centerX * cat.unit, Math.max(mon.frame.x + ch.centerX * cat.unit, x));
    cat.y = mon.groundY;
  };
  const savedMon = typeof saved.pos?.monitorId === "string" ? world.monitor(saved.pos.monitorId) : undefined;
  if (savedMon && typeof saved.pos?.x === "number") place(saved.pos.x, savedMon);
  else place(world.primary().frame.x + world.primary().frame.w / 2, world.primary());
  // Free flight (a throw) stays on the cat's screen: it bounces off the edges.
  cat.bounds = () => {
    const f = (world.monitor(monId) ?? world.primary()).frame;
    return [f.x + ch.centerX * cat.unit * 0.7, f.x + f.w - ch.centerX * cat.unit * 0.7];
  };

  let lastSave = { t: performance.now(), needs: { ...needs }, monId };
  const save = async () => {
    lastSave = { t: performance.now(), needs: { ...needs }, monId };
    await host.saveState({ v: 1, needs, pos: { x: Math.round(cat.x), monitorId: monId }, lastSeen: Date.now() });
  };

  // ---------- brain ----------
  const ctx: Ctx = { now: 0, needs: NEUTRAL, traits: settings.traits, day: 0, cursor: null, platform: null, toys: world.toys, activity: "rest" };
  let needsT = performance.now();
  const refresh = (c: Ctx) => {
    const dt = c.now - needsT;
    needsT = c.now;
    const cur = world.cursor && c.now - world.cursor.t < CURSOR_RECENT_MS ? world.cursor : null;
    const dist = cur ? Math.hypot(cur.x - cat.x, cur.y - (cat.y - 40 * cat.unit)) : Infinity;
    if (settings.needsEnabled) needs = dt > 60_000 ? offline(needs, dt) : drift(needs, cat.activity(), dt, dist < ATTENTION_PX);
    c.needs = settings.needsEnabled ? needs : NEUTRAL;
    c.traits = settings.traits;
    c.day = dayActivity();
    c.cursor = cur ? { x: cur.x, y: cur.y, dist, idleMs: c.now - cur.t } : null;
    c.platform = cat.platform;
    c.activity = cat.activity();
    cat.speedFactor = settings.speed * (0.8 + 0.2 * (c.needs.energy / 100)); // tired = slower walk
    const moved = (["energy", "hunger", "affection", "playfulness"] as const).some((k) => Math.abs(needs[k] - lastSave.needs[k]) >= SAVE_ON_DELTA);
    if (moved || monId !== lastSave.monId || c.now - lastSave.t > SAVE_EVERY_MS) void save();
  };
  const brain = new Brain(cat, ctx, refresh, () => cat.preempt());
  // M4: platforms, riding/falling (owns cat.onUngrounded), toys, world behaviors, menu feed/yarn/box/summon
  const m4 = await initM4({ cat, brain, ctx, settings: () => settings, wake: () => wake(), sprites, canvas: renderer.app.canvas, origin: () => info.monitor.frame });

  // ---------- outputs: hit region and secondary draw lists, only on change ----------
  let lastHit = "";
  let lastMask: unknown = null;
  let hitAt = -Infinity;
  /** Returns ms until it needs another call (a throttled update is pending), else Infinity. */
  const syncHit = (now: number): number => {
    if (m4.hidden()) {
      // M5: napping out of sight: no cat region (toys keep theirs)
      const key = `hidden|${m4.hitKey()}`;
      if (key !== lastHit) host.setHitRegions(m4.hitRegions());
      [lastHit, lastMask] = [key, null];
      return Infinity;
    }
    const mask = cat.player.clip.masks[cat.player.frame]!;
    const key = `${renderer.cellX},${renderer.cellY},${cat.unit},${cat.mirrored}|${m4.hitKey()}`;
    if (key === lastHit && mask === lastMask) return Infinity;
    // The mask (~5 KB) is only sent when the frame changes; moves send the position alone.
    const regions = [{ id: "cat", x: renderer.cellX, y: renderer.cellY, scale: cat.unit, mirrored: cat.mirrored, maskW: mask.w, maskH: mask.h, ...(mask !== lastMask ? { mask: mask.mask } : {}) }, ...m4.hitRegions()];
    // Perf (M5): each update is an IPC round trip. With the cursor away from every region, a walk
    // sends at most HIT_FAR_MS-spaced updates (and the loop comes back for the last one). Not known
    // yet (no move since launch; Rust re-sends it 2 s after overlay_info) counts as away.
    const cur = world.cursor;
    const near = !!cur && regions.some((r) => cur.x > r.x - HIT_NEAR_PX && cur.x < r.x + r.maskW * r.scale + HIT_NEAR_PX && cur.y > r.y - HIT_NEAR_PX && cur.y < r.y + r.maskH * r.scale + HIT_NEAR_PX);
    if (!near && now - hitAt < HIT_FAR_MS) return HIT_FAR_MS - (now - hitAt);
    host.setHitRegions(regions);
    hitAt = now;
    lastHit = key;
    lastMask = mask;
    return Infinity;
  };
  const drawn = new Map<string, string>();
  const syncDraw = () => {
    if (!inTauri) return;
    const side = (ch.frameWidth + 2 * PAD) * cat.unit;
    const x0 = renderer.cellX - PAD * cat.unit;
    const y0 = renderer.cellY - PAD * cat.unit;
    for (const m of world.monitors) {
      if (m.primary) continue;
      const f = m.frame;
      const over = !m4.hidden() && x0 < f.x + f.w && x0 + side > f.x && y0 < f.y + f.h && y0 + side > f.y;
      const items = [...m4.drawItems(m, "back"), ...(over ? renderer.drawItems(cat) : []), ...m4.drawItems(m, "front")];
      const key = JSON.stringify(items);
      if (key !== (drawn.get(m.id) ?? "[]")) host.emitDraw(m.id, { items });
      drawn.set(m.id, key);
    }
  };

  // ---------- loop: rAF while something moves, a single timeout per needed change while still ----------
  let last = performance.now();
  let timer = 0;
  let raf = 0;
  const step = () => {
    timer = raf = 0;
    if (world.paused) return; // tray "Pause": no simulation at all until unpaused (menu handler below)
    const now = performance.now();
    const dt = now - last;
    last = now;
    if (!cat.held) monId = settings.addons.multiMonitor ? world.monitorAt(cat.x, cat.y - 1).id : world.primary().id; // M4: follows the cat across screens
    const mon = world.monitor(monId) ?? world.primary();
    cat.unit = settings.zoom / mon.scaleFactor;
    const gliding = m4.beforeStep(now);
    cat.platform = world.platformUnder(cat.x, cat.y, monId);
    const hidden = m4.hidden(); // M5: out of sight (full-screen app): nothing to draw
    const vis = hidden ? "hidden" : "";
    if (renderer.app.canvas.style.visibility !== vis) renderer.app.canvas.style.visibility = vis;
    let next = Math.min(brain.update(now), interact.update(dt), cat.update(dt), hidden ? Infinity : renderer.present(cat, dt, info.monitor.frame), m4.step(now, dt, gliding));
    next = Math.min(next, syncHit(now));
    syncDraw();
    if (location.search.includes("X1")) next = Math.max(next, 1000); // TEMP-PERF
    if (location.search.includes("X2") && performance.now() > 15000) return; // TEMP-PERF
    if (next <= 16) raf = requestAnimationFrame(step);
    else if (next < Infinity) timer = window.setTimeout(step, next);
    else timer = window.setTimeout(step, 1000); // never fully idle: the brain still ticks
  };
  const wake = () => {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    step();
  };

  // ---------- backend events ----------
  host.on<CursorPos>("cursor", (p) => (world.cursor = { x: p.x, y: p.y, t: performance.now() })); // read at brain ticks; no wake
  const interact = mountInteract({ cat, brain, ctx, renderer, frame: () => info.monitor.frame, settings: () => settings, wake, relocate: () => void (monId = settings.addons.multiMonitor ? world.monitorAt(cat.x, cat.y - 1).id : world.primary().id) }); // M3, after the cursor listener above
  // Every field applies live: zoom/speed/traits/needs/features are read each step or brain tick
  // (cat.unit, cat.speedFactor, ctx.traits, ctx.needs, world.features), sound in interact.ts.
  host.on<Settings>("settings-changed", (s) => {
    userSettings = withDefaults(s);
    settings = userSettings;
    if (!settings.addons.multiMonitor && world.monitorAt(cat.x, cat.y - 1).id !== world.primary().id) {
      brain.stop();
      place(cat.x, world.primary());
      cat.place(cat.x, cat.y); // drop any motion aimed at the other screen
    }
    wake();
  });
  host.on<MonitorInfo[]>("monitors-changed", (ms) => {
    world.monitors = ms;
    const me = ms.find((m) => m.id === info.monitor.id);
    if (!me?.primary) {
      void save().then(() => location.reload()); // this overlay is no longer the primary one
      return;
    }
    info = { monitor: me, monitors: ms };
    place(cat.x, world.monitor(monId) ?? world.primary());
    wake();
  });
  // Settings "Reset cat" (Rust deleted the saved state): default needs, back on the primary's Dock, a new personality.
  host.on("reset", () => {
    needs = { ...NEEDS0 };
    brain.stop();
    const pm = world.primary();
    place(pm.dock && pm.dock.y >= pm.frame.y + pm.frame.h / 2 ? pm.dock.x + pm.dock.w / 2 : pm.frame.x + pm.frame.w / 2, pm);
    cat.place(cat.x, cat.y);
    cat.mirrored = Math.random() < 0.5;
    void host.saveSettings({ ...userSettings, traits: randomTraits() }); // broadcasts settings-changed (overlay + settings window)
    void save();
    wake();
  });
  host.on<MenuAction>("menu", (a) => {
    if (a === "pause") {
      // Rust hides/shows the overlays; we stop the loop entirely and drop every hit region.
      world.paused = !world.paused;
      if (world.paused) {
        clearTimeout(timer);
        cancelAnimationFrame(raf);
        host.setHitRegions([]);
        for (const id of drawn.keys()) host.emitDraw(id, { items: [] });
        drawn.clear();
        [lastHit, lastMask] = ["", null];
        return;
      }
      last = performance.now(); // no catch-up of the paused time
    } else if (world.paused && a !== "quit") return; // nothing else runs while paused (Rust handles settings)
    if (a === "quit") void save().then(() => host.readyToQuit());
    else if (a === "nap") brain.interrupt(napNow, PRIORITY.USER);
    else m4.menu(a); // M4: feed (bowl), yarn, box, summon
    // "laser": M3. "pause" | "settings": handled by Rust.
    wake();
  });
  if (!inTauri) addEventListener("pagehide", () => void save());

  if (import.meta.env.DEV && !inTauri && new URLSearchParams(location.search).has("debug")) {
    const { mountDebug } = await import("./debug");
    mountDebug({ brain, cat, ctx, wake });
  }
  // Perf harness (DESKAT_PERF env in Rust -> ?perf=): pins the cat asleep or pacing for CPU/RAM measurements.
  const perf = new URLSearchParams(location.search).get("perf");
  if (perf?.startsWith("sleep") || perf === "walk" || perf === "idle")
    brain.interrupt({ id: "perf", score: () => 0, *run(c) {
      if (perf !== "walk") yield c.goTo(perf === "idle" ? "idle" : "sleep");
      for (;;) yield perf !== "walk" ? { until: () => false } : c.walkTo(c.x < (c.range[0] + c.range[1]) / 2 ? c.range[1] - 50 : c.range[0] + 50);
    } }, PRIORITY.DRAG);
  step();
}
