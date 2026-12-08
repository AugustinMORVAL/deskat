//! Menu bar icon, same menu as manager-v1: the cat's actions ("menu" event to the overlay), then
//! chase / size / hide / start at login / quit, handled here. Rust owns settings.json.

use std::sync::Mutex;
use std::sync::atomic::Ordering::Relaxed;

use serde_json::{Value, json};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;

use crate::{Backend, emit_primary, show_overlays};

const SIZES: [(&str, &str); 3] = [("small", "Small"), ("medium", "Medium"), ("large", "Large")];

struct Tray {
    settings: Mutex<Value>,
    sizes: Vec<CheckMenuItem<tauri::Wry>>,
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
    let saved = crate::store::load_settings(app.clone()).ok().flatten().unwrap_or_else(|| json!({}));
    let size = saved.get("size").and_then(Value::as_str).unwrap_or("small").to_string();
    let chase_on = saved.get("chase").and_then(Value::as_bool).unwrap_or(true);
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    let check = |id: &str, text: &str, on: bool| CheckMenuItem::with_id(app, id, text, true, on, None::<&str>);
    let sizes = SIZES.iter().map(|(id, name)| check(&format!("size-{id}"), name, *id == size)).collect::<tauri::Result<Vec<_>>>()?;
    let size_menu = Submenu::with_items(app, "Size", true, &sizes.iter().map(|s| s as &dyn tauri::menu::IsMenuItem<_>).collect::<Vec<_>>())?;
    let login = app.autolaunch().is_enabled().unwrap_or(false);
    let menu = Menu::with_items(
        app,
        &[
            &item("come", "Come here!")?,
            &item("nap", "Take a nap")?,
            &item("wake", "Wake up")?,
            &PredefinedMenuItem::separator(app)?,
            &check("chase", "Chase my mouse", chase_on)?,
            &size_menu,
            &check("hide", "Hide cat", false)?,
            &check("login", "Start at login", login)?,
            &PredefinedMenuItem::separator(app)?,
            &item("quit", "Quit desKat")?,
        ],
    )?;
    app.manage(Tray { settings: Mutex::new(json!({ "size": size, "chase": chase_on })), sizes });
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
    let tray = app.state::<Tray>();
    let set = |key: &str, v: Value| {
        let mut s = tray.settings.lock().unwrap();
        s[key] = v;
        if let Err(e) = crate::store::save_settings(app, &s) {
            eprintln!("deskat: settings: {e}");
        }
    };
    match id {
        "come" | "nap" | "wake" => emit_primary(app, "menu", id),
        "chase" => {
            let on = !tray.settings.lock().unwrap()["chase"].as_bool().unwrap_or(true);
            set("chase", json!(on));
        }
        "hide" => {
            let st = app.state::<Backend>();
            let hidden = !st.paused.load(Relaxed);
            st.paused.store(hidden, Relaxed);
            show_overlays(app, !hidden);
        }
        "login" => {
            let auto = app.autolaunch();
            let r = if auto.is_enabled().unwrap_or(false) { auto.disable() } else { auto.enable() };
            if let Err(e) = r {
                eprintln!("deskat: start at login: {e}");
            }
        }
        "quit" => app.exit(0),
        _ => {
            if let Some(size) = id.strip_prefix("size-") {
                for (item, (sid, _)) in tray.sizes.iter().zip(SIZES) {
                    let _ = item.set_checked(sid == size); // radio: undo AppKit's toggle on the others
                }
                set("size", json!(size));
            }
        }
    }
}
