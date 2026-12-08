// Sound slots (PLAN §8.3). WebAudio, files in public/sounds/<slot>.wav (silent placeholders by
// default, see public/sounds/README.md). Off by default; muted while any mute reason is active.
// Never throws: a missing/undecodable file or a broken AudioContext just means silence.

export type SoundSlot = "purr" | "meow" | "chirp" | "hiss";
export type MuteReason = "meeting" | "fullscreen";

let enabled = false;
let volume = 0.6;
const mutes = new Set<MuteReason>();
const wantedLoops = new Set<SoundSlot>();
const playingLoops = new Map<SoundSlot, AudioBufferSourceNode>();
const buffers = new Map<SoundSlot, Promise<AudioBuffer | null>>();
let ctx: AudioContext | null = null;
let out: GainNode | null = null;

const audible = () => enabled && volume > 0 && mutes.size === 0;

function audio(): { ctx: AudioContext; out: GainNode } | null {
  try {
    if (!ctx) {
      ctx = new AudioContext();
      out = ctx.createGain();
      out.gain.value = volume;
      out.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return { ctx, out: out! };
  } catch {
    return null;
  }
}

function load(slot: SoundSlot): Promise<AudioBuffer | null> {
  let p = buffers.get(slot);
  if (!p) {
    p = (async () => {
      try {
        const a = audio();
        const res = await fetch(`${import.meta.env.BASE_URL}sounds/${slot}.wav`);
        if (!a || !res.ok) return null;
        return await a.ctx.decodeAudioData(await res.arrayBuffer());
      } catch {
        return null;
      }
    })();
    buffers.set(slot, p);
  }
  return p;
}

async function startSource(slot: SoundSlot, loop: boolean): Promise<AudioBufferSourceNode | null> {
  const buf = await load(slot);
  const a = audio();
  if (!buf || !a || !audible()) return null;
  try {
    const src = a.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = loop;
    src.connect(a.out);
    src.start();
    return src;
  } catch {
    return null;
  }
}

function stopSource(slot: SoundSlot) {
  try { playingLoops.get(slot)?.stop(); } catch { /* already stopped */ }
  playingLoops.delete(slot);
}

// Start wanted loops when audible, stop everything when not.
function sync() {
  if (out && ctx) out.gain.setTargetAtTime(volume, ctx.currentTime, 0.05);
  if (!audible()) {
    for (const slot of [...playingLoops.keys()]) stopSource(slot);
    return;
  }
  for (const slot of wantedLoops) {
    if (playingLoops.has(slot)) continue;
    startSource(slot, true).then((src) => {
      if (!src) return;
      // Still wanted and nobody beat us to it? Keep it; otherwise drop this one.
      if (!wantedLoops.has(slot) || playingLoops.has(slot) || !audible()) { try { src.stop(); } catch { /* */ } return; }
      playingLoops.set(slot, src);
    });
  }
}

export function configure(opts: { enabled: boolean; volume: number }) {
  enabled = opts.enabled;
  volume = Math.min(1, Math.max(0, opts.volume));
  sync();
}

export function setMuted(reason: MuteReason, on: boolean) {
  if (on) mutes.add(reason); else mutes.delete(reason);
  sync();
}

export function play(slot: SoundSlot) {
  if (audible()) void startSource(slot, false);
}

export function startLoop(slot: SoundSlot) {
  wantedLoops.add(slot);
  sync();
}

export function stopLoop(slot: SoundSlot) {
  wantedLoops.delete(slot);
  stopSource(slot);
}
