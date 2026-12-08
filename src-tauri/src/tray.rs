//! Menu bar icon (PLAN.md §8.1). Every click emits "menu" (MenuAction) to the primary overlay;
//! Rust itself also handles pause, settings and quit.

use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{ActivationPolicy, AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::{Backend, emit_primary, show_overlays};

struct Checks {
    laser: CheckMenuItem<tauri::Wry>,
    pause: CheckMenuItem<tauri::Wry>,
    toys: [MenuItem<tauri::Wry>; 3], // feed, yarn, box
}

/// 18x18 cat head, drawn at 2x for Retina. Template image: only alpha matters.
const ICON: [&str; 18] = [
    "..................",
    "..................",
    "..##..........##..",
    "..###........###..",
    "..####......####..",
    "..##############..",
    ".################.",
    ".################.",
    ".####..####..####.",
    ".####..####..####.",
    ".################.",
    ".#######..#######.",
    ".################.",
    "..##############..",
    "...############...",
    "....##########....",
    "..................",
    "..................",
];

fn icon() -> Image<'static> {
    const S: usize = 2;
    let n = ICON.len() * S;
    let mut rgba = vec![0u8; n * n * 4];
    for (y, row) in ICON.iter().enumerate() {
        for (x, c) in row.bytes().enumerate() {
            if c == b'#' {
                for (dy, dx) in (0..S).flat_map(|dy| (0..S).map(move |dx| (dy, dx))) {
                    let i = ((y * S + dy) * n + x * S + dx) * 4;
                    rgba[i + 3] = 255; // black, opaque
                }
            }
        }
    }
    Image::new_owned(rgba, n as u32, n as u32)
}

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    let laser = CheckMenuItem::with_id(app, "laser", "Laser pointer", true, false, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", "Pause", true, false, None::<&str>)?;
    let toys = [item("feed", "Feed")?, item("yarn", "Throw yarn ball")?, item("box", "Bring box")?];
    let menu = Menu::with_items(
        app,
        &[
            &toys[0],
            &toys[1],
            &toys[2],
            &laser,
            &item("summon", "Summon cat")?,
            &item("nap", "Nap now")?,
            &PredefinedMenuItem::separator(app)?,
            &pause,
            &item("settings", "Settings…")?,
            &PredefinedMenuItem::separator(app)?,
            &item("quit", "Quit desKat")?,
        ],
    )?;
    app.manage(Checks { laser, pause, toys });
    let saved = crate::store::load_settings(app.clone()).ok().flatten().unwrap_or_default();
    apply_addons(app, &saved);
    TrayIconBuilder::with_id("deskat")
        .icon_templated(icon())
        .tooltip("desKat")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(on_menu)
        .build(app)?;
    Ok(())
}

fn on_menu(app: &AppHandle, ev: MenuEvent) {
    let id = ev.id().as_ref();
    emit_primary(app, "menu", id);
    match id {
        "pause" => set_paused(app, !app.state::<Backend>().paused.load(Relaxed)),
        "laser" => {
            // The frontend owns laser mode and confirms via set_menu_state; undo AppKit's toggle.
            let c = &app.state::<Checks>().laser;
            let _ = c.set_checked(!c.is_checked().unwrap_or(false));
        }
        "settings" => open_settings(app),
        "quit" => {
            let app = app.clone();
            std::thread::spawn(move || {
                let st = app.state::<Backend>();
                let deadline = Instant::now() + Duration::from_millis(500);
                while !st.quit_ready.load(Relaxed) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                }
                app.exit(0);
            });
        }
        _ => {}
    }
}

/// Hides/shows every overlay. Idempotent.
fn set_paused(app: &AppHandle, paused: bool) {
    let st = app.state::<Backend>();
    let _ = app.state::<Checks>().pause.set_checked(paused);
    if st.paused.swap(paused, Relaxed) == paused {
        return;
    }
    show_overlays(app, !paused);
    if !paused {
        st.world_dirty.store(true, Relaxed);
    }
}

/// Check marks; `paused` is also applied (hide/show) so Rust and the frontend never disagree.
#[tauri::command]
pub fn set_menu_state(app: AppHandle, laser: bool, paused: bool) {
    let _ = app.state::<Checks>().laser.set_checked(laser);
    set_paused(&app, paused);
}

/// Add-ons (Settings.addons, off by default): their menu items are greyed out while off.
pub fn apply_addons(app: &AppHandle, settings: &serde_json::Value) {
    let on = |k: &str| settings.pointer(&format!("/addons/{k}")).and_then(serde_json::Value::as_bool).unwrap_or(false);
    let c = app.state::<Checks>();
    for t in &c.toys {
        let _ = t.set_enabled(on("toys"));
    }
    let _ = c.laser.set_enabled(on("laser"));
}

/// Opens or focuses the settings window. While it is open the app is a Regular app (Dock icon)
/// so it can take keyboard focus; back to Accessory when it closes.
fn open_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let _ = app.set_activation_policy(ActivationPolicy::Regular);
    let built = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
        .title("desKat Settings")
        .inner_size(520.0, 640.0)
        .center()
        .build();
    match built {
        Ok(w) => {
            let a = app.clone();
            w.on_window_event(move |e| {
                if let WindowEvent::Destroyed = e {
                    let _ = a.set_activation_policy(ActivationPolicy::Accessory);
                }
            });
            let _ = w.set_focus();
        }
        Err(e) => {
            eprintln!("deskat: settings window failed: {e}");
            let _ = app.set_activation_policy(ActivationPolicy::Accessory);
        }
    }
}
