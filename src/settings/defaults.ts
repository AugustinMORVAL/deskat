// Shared by the settings window and the overlay.
import type { Settings } from "../types/ipc";

export type Traits = Settings["traits"];

export const DEFAULT_SETTINGS: Settings = {
  zoom: 1,
  speed: 1,
  traits: { lazy: 0.5, curious: 0.5, clingy: 0.5, chaotic: 0.5 }, // until the cat rolls its own
  needsEnabled: true,
  features: { cursorGames: true, windowWalking: true },
  addons: { typing: false, laser: false, toys: false, knickKnacks: false, multiMonitor: false },
  sound: { enabled: false, volume: 0.6 },
  launchAtLogin: false,
};

export const PRESETS: { name: string; traits: Traits }[] = [
  { name: "Couch potato", traits: { lazy: 0.9, curious: 0.2, clingy: 0.4, chaotic: 0.1 } },
  { name: "Explorer", traits: { lazy: 0.25, curious: 0.9, clingy: 0.3, chaotic: 0.4 } },
  { name: "Velcro cat", traits: { lazy: 0.4, curious: 0.4, clingy: 0.95, chaotic: 0.2 } },
  { name: "Little gremlin", traits: { lazy: 0.15, curious: 0.6, clingy: 0.3, chaotic: 0.95 } },
];

// Each trait uniform in 0.1..0.9 (rounded to 0.05): extremes stay a deliberate choice.
export function randomTraits(): Traits {
  const r = () => Math.round((0.1 + Math.random() * 0.8) * 20) / 20;
  return { lazy: r(), curious: r(), clingy: r(), chaotic: r() };
}

// Fill gaps in a saved (possibly older / partial) settings object. null => defaults.
export function withDefaults(s: Partial<Settings> | null | undefined): Settings {
  const d = DEFAULT_SETTINGS;
  return {
    ...d,
    ...s,
    traits: { ...d.traits, ...s?.traits },
    features: { cursorGames: s?.features?.cursorGames ?? d.features.cursorGames, windowWalking: s?.features?.windowWalking ?? d.features.windowWalking },
    addons: { ...d.addons, ...s?.addons },
    sound: { ...d.sound, ...s?.sound },
  };
}
