//! Persistence: opaque JSON files in the app data dir, written atomically (temp + fsync + rename).

use std::io::Write;
use std::path::PathBuf;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;

const STATE: &str = "state.json";
const SETTINGS: &str = "settings.json";

fn path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|d| d.join(name)).map_err(|e| e.to_string())
}

/// Missing file = `None`. A corrupt file is also `None` (left on disk; the next save replaces it).
fn load(app: &AppHandle, name: &str) -> Result<Option<Value>, String> {
    match std::fs::read(path(app, name)?) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn save(app: &AppHandle, name: &str, value: &Value) -> Result<(), String> {
    let p = path(app, name)?;
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(p.parent().expect("file in a dir"))?;
        let tmp = p.with_extension("json.tmp");
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&serde_json::to_vec_pretty(value)?)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &p)
    };
    write().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_state(app: AppHandle) -> Result<Option<Value>, String> {
    load(&app, STATE)
}

#[tauri::command]
pub fn save_state(app: AppHandle, state: Value) -> Result<(), String> {
    save(&app, STATE, &state)
}

#[tauri::command]
pub fn load_settings(app: AppHandle) -> Result<Option<Value>, String> {
    load(&app, SETTINGS)
}

/// Saves, broadcasts "settings-changed" to every window, then applies `launchAtLogin`.
#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Value) -> Result<(), String> {
    save(&app, SETTINGS, &settings)?;
    let _ = app.emit("settings-changed", &settings);
    crate::tray::apply_addons(&app, &settings);
    if let Some(on) = settings.get("launchAtLogin").and_then(Value::as_bool) {
        let auto = app.autolaunch();
        if auto.is_enabled().ok() != Some(on) {
            let r = if on { auto.enable() } else { auto.disable() };
            r.map_err(|e| format!("launch at login: {e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn reset_state(app: AppHandle) -> Result<(), String> {
    match std::fs::remove_file(path(&app, STATE)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
        _ => {}
    }
    let _ = app.emit("reset", ());
    Ok(())
}
