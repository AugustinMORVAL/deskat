// Browser-only debug panel (?debug, dev server, never loaded in Tauri): needs, current behavior,
// top scores, buttons to force a behavior or send a menu action. Also draws the fake Dock.
import { behaviors, PRIORITY, type Brain, type Ctx } from "./brain";
import type { Cat } from "./cat";
import { host } from "./host";
import { world } from "./world";

export function mountDebug({ brain, cat, ctx, wake }: { brain: Brain; cat: Cat; ctx: Ctx; wake: () => void }) {
  const dock = document.createElement("div");
  const panel = document.createElement("div");
  const out = document.createElement("pre");
  const bar = document.createElement("div");
  panel.style.cssText = "position:fixed;left:8px;top:8px;font:11px/1.35 monospace;color:#eee;background:#000a;padding:8px;border-radius:6px;z-index:9";
  out.style.margin = "0";
  for (const name of [...behaviors.map((b) => b.id), "menu:nap", "menu:feed", "menu:laser", "menu:yarn", "menu:box", "menu:summon", "menu:knick", "menu:pause", "menu:quit", "world:meeting", "world:fullscreen"]) {
    const b = document.createElement("button");
    b.textContent = name;
    b.style.cssText = "font:10px monospace;margin:2px";
    b.onclick = () => {
      if (name.startsWith("menu:")) host.emitLocal("menu", name.slice(5));
      else if (name === "world:meeting") world.meeting = !world.meeting; // M5 (until the next fake "world" snapshot)
      else if (name === "world:fullscreen") world.fullScreen = world.fullScreen.length ? [] : [world.monitorAt(cat.x, cat.y - 1).id];
      else brain.interrupt(behaviors.find((x) => x.id === name)!, PRIORITY.USER);
      wake();
    };
    bar.appendChild(b);
  }
  panel.append(out, bar);
  document.body.append(dock, panel);
  document.body.style.background = "#3b4252";

  setInterval(() => {
    const m = world.primary();
    for (const o of world.monitors.filter((o) => !o.primary)) {
      const f = o.frame; // ?mon2: the fake second screen
      let el = document.getElementById(`mon-${o.id}`);
      if (!el) document.body.prepend((el = Object.assign(document.createElement("div"), { id: `mon-${o.id}` })));
      el.style.cssText = `position:fixed;left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px;background:#434c5e;outline:1px dashed #fff5`;
    }
    if (m.dock) dock.style.cssText = `position:fixed;left:${m.dock.x}px;top:${m.dock.y}px;width:${m.dock.w}px;height:${m.dock.h}px;background:#fff3;border-radius:14px 14px 0 0`;
    const bars = (v: number) => "#".repeat(Math.round(v / 5)).padEnd(20, ".");
    const n = ctx.needs;
    const t = ctx.traits;
    out.textContent = [
      `energy      ${bars(n.energy)} ${n.energy.toFixed(1)}`,
      `hunger      ${bars(n.hunger)} ${n.hunger.toFixed(1)}`,
      `affection   ${bars(n.affection)} ${n.affection.toFixed(1)}`,
      `playfulness ${bars(n.playfulness)} ${n.playfulness.toFixed(1)}`,
      `traits lazy ${t.lazy.toFixed(2)} curious ${t.curious.toFixed(2)} clingy ${t.clingy.toFixed(2)} chaotic ${t.chaotic.toFixed(2)}`,
      `day ${ctx.day.toFixed(2)}  activity ${ctx.activity}  cursor ${ctx.cursor ? Math.round(ctx.cursor.dist) + "px" : "-"}`,
      `meeting ${world.meeting}  fullscreen [${world.fullScreen.join()}]  paused ${world.paused}`,
      `behavior ${brain.current ? `${brain.current.b.id} (p${brain.current.priority})` : "-"}  last ${brain.last}`,
      `pose ${cat.pose}:${cat.player.frame}  x ${Math.round(cat.x)} y ${Math.round(cat.y)} ${cat.mirrored ? "<" : ">"}`,
      `top ${brain.top.map((s) => `${s.id} ${s.s}`).join(" | ")}`,
    ].join("\n");
  }, 250);
}
