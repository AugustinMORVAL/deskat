// Settings window (PLAN §8.2). Plain DOM: settings.html holds the markup, controls are bound by
// data-path ("features.cursorGames") to the Settings object. Every change is saved at once
// (sliders debounced); "settings-changed" from elsewhere is reflected back into the controls.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PermissionKind, PermissionState, Settings } from "../types/ipc";
import { DEFAULT_SETTINGS, PRESETS, randomTraits, withDefaults, type Traits } from "./defaults";

// ---------- backend (Tauri, or localStorage + fake permissions for a browser preview) ----------
const inTauri = "__TAURI_INTERNALS__" in window;
const LS_KEY = "deskat-settings";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (inTauri) return invoke<T>(cmd, args);
  switch (cmd) {
    case "load_settings": return JSON.parse(localStorage.getItem(LS_KEY) ?? "null") as T;
    case "save_settings": localStorage.setItem(LS_KEY, JSON.stringify(args!.settings)); return undefined as T;
    case "permissions": return { screenRecording: "granted", accessibility: "denied", inputMonitoring: "unknown" } as T;
    default: console.info("[preview] invoke", cmd, args); return undefined as T;
  }
}

// ---------- state ----------
let settings: Settings = structuredClone(DEFAULT_SETTINGS);

const getPath = (path: string): unknown => path.split(".").reduce<any>((o, k) => o?.[k], settings);
function setPath(path: string, value: unknown) {
  const keys = path.split(".");
  const last = keys.pop()!;
  (keys.reduce<any>((o, k) => o[k], settings))[last] = value;
}

let saveTimer: number | undefined;
function save(debounce = 0) {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    call("save_settings", { settings }).catch((e) => console.error("save_settings failed", e));
  }, debounce);
}

// ---------- rendering ----------
const $ = <T extends Element>(sel: string) => document.querySelector<T>(sel)!;
const $$ = <T extends Element>(sel: string) => [...document.querySelectorAll<T>(sel)];

function formatValue(path: string, v: number): string {
  if (path === "speed") return `${v.toFixed(2).replace(/0$/, "")}×`;
  return `${Math.round(v * 100)}%`;
}

function render() {
  for (const r of $$<HTMLInputElement>('input[name="zoom"]')) r.checked = Number(r.value) === settings.zoom;
  for (const el of $$<HTMLInputElement>("input[data-path]")) {
    const v = getPath(el.dataset.path!);
    // Don't yank a control the user is holding (our own save echoes back as settings-changed).
    if (el !== document.activeElement || el.type === "checkbox") {
      if (el.type === "checkbox") el.checked = Boolean(v);
      else el.value = String(v);
    }
  }
  for (const out of $$<HTMLOutputElement>("output[data-for]")) {
    out.value = formatValue(out.dataset.for!, Number(getPath(out.dataset.for!)));
  }
  $<HTMLInputElement>("#volume").disabled = !settings.sound.enabled;
}

// ---------- wiring ----------
for (const r of $$<HTMLInputElement>('input[name="zoom"]')) {
  r.addEventListener("change", () => {
    settings.zoom = Number(r.value) as Settings["zoom"];
    save();
  });
}

for (const el of $$<HTMLInputElement>("input[data-path]")) {
  const path = el.dataset.path!;
  if (el.type === "checkbox") {
    el.addEventListener("change", () => { setPath(path, el.checked); render(); save(); });
  } else {
    el.addEventListener("input", () => { setPath(path, Number(el.value)); render(); save(150); });
  }
}

function setTraits(t: Traits) {
  settings.traits = { ...t };
  render();
  save();
}
const presetRow = $("#presets");
for (const p of PRESETS) {
  const b = document.createElement("button");
  b.textContent = p.name;
  b.addEventListener("click", () => setTraits(p.traits));
  presetRow.insertBefore(b, $("#reroll"));
}
$("#reroll").addEventListener("click", () => setTraits(randomTraits()));

// ---------- permissions ----------
const STATE_LABEL: Record<PermissionState, string> = { granted: "Granted", denied: "Not granted", unknown: "Unknown" };

async function refreshPermissions() {
  try {
    const perms = await call<Record<PermissionKind, PermissionState>>("permissions");
    for (const row of $$<HTMLElement>(".perm")) {
      const state = perms[row.dataset.kind as PermissionKind] ?? "unknown";
      row.dataset.state = state;
      row.querySelector(".state")!.textContent = STATE_LABEL[state];
    }
  } catch (e) {
    console.error("permissions failed", e);
  }
}
for (const row of $$<HTMLElement>(".perm")) {
  row.querySelector("button")!.addEventListener("click", () => {
    call("open_permission_settings", { kind: row.dataset.kind }).catch((e) => console.error(e));
  });
}
// The user comes back from System Settings: re-check.
window.addEventListener("focus", refreshPermissions);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshPermissions(); });

// ---------- reset cat (inline confirm) ----------
const resetAsk = $<HTMLButtonElement>("#reset-ask");
const resetCancel = $<HTMLButtonElement>("#reset-cancel");
const resetGo = $<HTMLButtonElement>("#reset-go");
const resetSmall = $("#reset-text small");
const RESET_HINT = resetSmall.textContent;
function confirming(on: boolean, hint = RESET_HINT) {
  resetAsk.hidden = on;
  resetCancel.hidden = resetGo.hidden = !on;
  resetSmall.textContent = on ? "Erase needs, mood and memories? Can't be undone." : hint;
}
resetAsk.addEventListener("click", () => confirming(true));
resetCancel.addEventListener("click", () => confirming(false));
resetGo.addEventListener("click", async () => {
  try {
    await call("reset_state");
    confirming(false, "Done. A fresh start.");
  } catch (e) {
    console.error("reset_state failed", e);
    confirming(false, "Reset failed.");
  }
  setTimeout(() => (resetSmall.textContent = RESET_HINT), 3000);
});

// ---------- boot ----------
async function boot() {
  try {
    settings = withDefaults(await call<Settings | null>("load_settings"));
  } catch (e) {
    console.error("load_settings failed, using defaults", e);
  }
  render();
  refreshPermissions();
  if (inTauri) {
    await listen<Settings>("settings-changed", (ev) => {
      settings = withDefaults(ev.payload);
      // An echo of our own save can be older than the slider being dragged: the slider wins.
      const held = document.activeElement;
      if (held instanceof HTMLInputElement && held.type === "range" && held.dataset.path) {
        setPath(held.dataset.path, Number(held.value));
      }
      render();
    });
  }
}
boot();
