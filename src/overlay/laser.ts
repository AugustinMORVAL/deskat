// Laser pointer mode (PLAN §6): a red dot at the cursor that the cat chases (behaviors-m3.ts).
// The dot is a DOM element on the primary overlay only (pointer-events: none, not a hit region, so
// clicks still go through). On a secondary monitor it is hidden (ponytail: add a DrawItem path if
// people play laser across screens).

export const LASER_MS = 3 * 60_000; // auto-ends after this, with a tired cat

export const laser = { on: false, since: 0 };

let dot: HTMLDivElement | null = null;

export function setLaser(on: boolean, now: number) {
  laser.on = on;
  laser.since = now;
  if (!dot) {
    dot = document.createElement("div");
    // Crisp 3 px core, soft glow around it.
    dot.style.cssText =
      "position:fixed;left:-1.5px;top:-1.5px;width:3px;height:3px;background:#ff2a1a;pointer-events:none;z-index:5;display:none;" +
      "box-shadow:0 0 2px 1px #ff4a3acc,0 0 8px 4px #ff1a0a55;will-change:transform";
    document.body.appendChild(dot);
  }
  if (!on) dot.style.display = "none";
}

/** Moves the dot to global (x, y); `frame` = this overlay's global rect (hidden when outside). */
export function placeDot(x: number, y: number, frame: { x: number; y: number; w: number; h: number }) {
  if (!dot || !laser.on) return;
  const inside = x >= frame.x && x < frame.x + frame.w && y >= frame.y && y < frame.y + frame.h;
  dot.style.display = inside ? "block" : "none";
  const snap = (v: number) => Math.round(v * devicePixelRatio) / devicePixelRatio;
  dot.style.transform = `translate(${snap(x - frame.x)}px, ${snap(y - frame.y)}px)`;
}
