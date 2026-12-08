// Pure gesture/physics helpers for M3 interactions (no DOM, no Pixi: used by scripts/interact.check.ts).

/** Spam-click detection: how many clicks fell in the last `windowMs`. */
export class ClickCounter {
  private times: number[] = [];
  constructor(private windowMs = 2000) {}
  /** Records a click at `t` (ms); returns the clicks in the window, this one included. */
  click(t: number): number {
    this.times = this.times.filter((x) => t - x < this.windowMs);
    this.times.push(t);
    return this.times.length;
  }
  reset() {
    this.times = [];
  }
}

/**
 * Petting: back-and-forth strokes over the cat = direction reversals of the pointer, per axis.
 * A reversal only counts after `minTravel` px in the new direction (hand tremor is not a stroke).
 */
export class Strokes {
  private axes = [{ dir: 0, ext: NaN }, { dir: 0, ext: NaN }];
  private times: number[] = [];
  constructor(private minTravel = 6) {}

  feed(x: number, y: number, t: number) {
    [x, y].forEach((v, i) => {
      const a = this.axes[i]!;
      if (Number.isNaN(a.ext)) return void (a.ext = v);
      const d = v - a.ext;
      if (d * a.dir > 0) a.ext = v; // still going the same way: extend the stroke
      else if (Math.abs(d) >= this.minTravel) {
        if (a.dir !== 0) this.times.push(t); // turned around: one reversal
        a.dir = Math.sign(d);
        a.ext = v;
      }
    });
    if (this.times.length > 32) this.times.splice(0, this.times.length - 32);
  }
  /** The pointer left the cat: the next stroke starts from scratch (reversal history is kept). */
  leave() {
    for (const a of this.axes) [a.dir, a.ext] = [0, NaN];
  }
  /** Reversals within the last `windowMs` before `t`. */
  count(t: number, windowMs: number): number {
    return this.times.filter((x) => t - x <= windowMs).length;
  }
  reset() {
    this.leave();
    this.times = [];
  }
}

/**
 * Damped pendulum hanging from a moving pivot (the scruff under the cursor). theta: radians, 0 = hanging
 * straight down, > 0 = the body swung to the right of the pivot. Driven by the pivot's horizontal
 * acceleration (the body lags behind the hand), bounded to +-max so the sprite stays in its canvas.
 */
export class Pendulum {
  theta = 0;
  omega = 0;
  constructor(
    public w0 = (2 * Math.PI) / 0.9, // natural frequency: ~0.9 s period (calibration knob)
    public zeta = 0.12, // damping ratio (calibration knob)
    public max = 0.8,
  ) {}

  /** Advances `dt` seconds; `accel` = pivot horizontal acceleration / pendulum length (1/s^2). */
  step(dt: number, accel = 0) {
    for (let left = Math.min(dt, 0.1); left > 1e-9; left -= 0.004) {
      const h = Math.min(0.004, left);
      const a = -this.w0 * this.w0 * Math.sin(this.theta) - 2 * this.zeta * this.w0 * this.omega - accel * Math.cos(this.theta);
      this.omega += a * h;
      this.theta += this.omega * h;
      if (Math.abs(this.theta) > this.max) {
        this.theta = Math.sign(this.theta) * this.max;
        if (this.omega * this.theta > 0) this.omega *= -0.3; // soft bounce off the limit
      }
    }
  }
}
