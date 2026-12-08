mod hit;
mod platform;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use hit::{HitRegion, Mask};
use platform::{Monitor, Native, PlatformAdapter, Rect};

/// Mirror of `OverlayInfo` in src/types/ipc.ts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct MonitorInfo {
    frame: Rect,
    work_area: Rect,
    scale_factor: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct OverlayInfo {
    monitor: MonitorInfo,
    ground_y: f64,
}

struct Overlay {
    info: OverlayInfo,
    /// Global top-left of the overlay window (logical points).
    origin: (f64, f64),
    region: Option<Mask>,
}

type SharedOverlay = Arc<Mutex<Overlay>>;

// ponytail: overlay = primary screen only (M1); one overlay per monitor in M4.
fn overlay_monitor(p: &impl PlatformAdapter) -> Option<Monitor> {
    p.monitors().into_iter().find(|m| m.primary)
}

fn info_for(m: &Monitor) -> OverlayInfo {
    let (f, wa) = (m.frame, m.work_area);
    let work = Rect { x: wa.x - f.x, y: wa.y - f.y, w: wa.w, h: wa.h };
    // Bottom inset of the work area = Dock at the bottom (the top inset is the menu bar).
    let dock_bottom = f.h - (work.y + work.h) > 0.0;
    OverlayInfo {
        monitor: MonitorInfo { frame: Rect { x: 0.0, y: 0.0, w: f.w, h: f.h }, work_area: work, scale_factor: m.scale_factor },
        ground_y: if dock_bottom { work.y + work.h } else { f.h },
    }
}

#[tauri::command]
fn overlay_info(state: tauri::State<SharedOverlay>) -> OverlayInfo {
    state.lock().unwrap().info.clone()
}

#[tauri::command]
fn set_hit_region(state: tauri::State<SharedOverlay>, region: Option<HitRegion>) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.region = match region {
        Some(r) => Some(Mask::update(s.region.take(), r)?),
        None => None,
    };
    Ok(())
}

/// Main thread only. Re-reads screen geometry; resizes the overlay and emits "overlay-changed" if it moved.
fn refresh_geometry(app: &tauri::AppHandle, win: &WebviewWindow, state: &SharedOverlay) {
    let Some(m) = overlay_monitor(&Native) else { return };
    let info = info_for(&m);
    let origin = (m.frame.x, m.frame.y);
    {
        let mut s = state.lock().unwrap();
        if s.info == info && s.origin == origin {
            return;
        }
        s.info = info.clone();
        s.origin = origin;
    }
    let _ = win.set_position(LogicalPosition::new(m.frame.x, m.frame.y));
    let _ = win.set_size(LogicalSize::new(m.frame.w, m.frame.h));
    let _ = app.emit("overlay-changed", info);
}

/// §2 rule 4: ~60 Hz cursor poll vs the current mask; toggles click-through only on change.
/// Every 60th tick, checks screen geometry on the main thread (Dock/resolution changes).
fn spawn_poller(app: tauri::AppHandle, win: WebviewWindow, state: SharedOverlay) {
    std::thread::spawn(move || {
        let p = Native;
        let mut clickable = false; // window starts click-through
        let mut tick: u32 = 0;
        loop {
            std::thread::sleep(Duration::from_millis(16));
            let (cx, cy) = p.cursor_position();
            let hit = {
                let s = state.lock().unwrap();
                s.region.as_ref().is_some_and(|m| m.hit(cx - s.origin.0, cy - s.origin.1))
            };
            if hit != clickable {
                clickable = hit;
                let _ = p.set_click_through(&win, !hit);
            }
            tick = tick.wrapping_add(1);
            if tick.is_multiple_of(60) {
                let (app2, win2, state2) = (app.clone(), win.clone(), state.clone());
                let _ = app.run_on_main_thread(move || refresh_geometry(&app2, &win2, &state2));
            }
        }
    });
}

#[cfg(target_os = "macos")]
tauri_nspanel::tauri_panel! {
    panel!(OverlayPanel {
        config: {
            can_become_key_window: false,
            can_become_main_window: false,
            hides_on_deactivate: false
        }
    })
}

/// §2 rules 1 and 3 on macOS: swap the NSWindow for a non-activating NSPanel so clicking the
/// cat never activates desKat or takes key focus, and pin it to every Space.
#[cfg(target_os = "macos")]
fn make_panel(win: &WebviewWindow) -> tauri::Result<()> {
    use tauri_nspanel::WebviewWindowExt;
    use tauri_nspanel::objc2_app_kit::{NSWindowCollectionBehavior as B, NSWindowStyleMask};

    let panel = win.to_panel::<OverlayPanel>()?;
    panel
        .add_style_mask(NSWindowStyleMask::NonactivatingPanel)
        .map_err(|e| tauri::Error::Io(std::io::Error::other(format!("{e:?}"))))?;
    panel.set_collection_behavior(B::CanJoinAllSpaces | B::Stationary | B::IgnoresCycle);
    panel.set_has_shadow(false);
    panel.show(); // orderFrontRegardless: visible without activating
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    builder
        .invoke_handler(tauri::generate_handler![overlay_info, set_hit_region])
        .setup(|app| {
            // §2 rule 2: no Dock icon, no Cmd-Tab entry.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let m = overlay_monitor(&Native).ok_or("no monitor found")?;
            let win = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html".into()))
                .title("desKat")
                .position(m.frame.x, m.frame.y)
                .inner_size(m.frame.w, m.frame.h)
                .transparent(true)
                .decorations(false)
                .shadow(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .resizable(false)
                .skip_taskbar(true)
                .focused(false)
                .focusable(false)
                .accept_first_mouse(true)
                .visible(false)
                .build()?;
            Native.set_click_through(&win, true)?;
            #[cfg(target_os = "macos")]
            make_panel(&win)?;
            #[cfg(not(target_os = "macos"))]
            win.show()?;

            let state: SharedOverlay = Arc::new(Mutex::new(Overlay {
                info: info_for(&m),
                origin: (m.frame.x, m.frame.y),
                region: None,
            }));
            app.manage(state.clone());
            spawn_poller(app.handle().clone(), win, state);

            // Dev only: the M0 animation viewer as a normal window.
            #[cfg(debug_assertions)]
            if std::env::var("DESKAT_VIEWER").as_deref() == Ok("1") {
                WebviewWindowBuilder::new(app, "viewer", WebviewUrl::App("viewer.html".into()))
                    .title("desKat — animation viewer")
                    .inner_size(1280.0, 860.0)
                    .build()?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(work_area: Rect) -> Monitor {
        Monitor { frame: Rect { x: 0.0, y: 0.0, w: 1512.0, h: 982.0 }, work_area, scale_factor: 2.0, primary: true }
    }

    #[test]
    fn ground_is_dock_top_when_dock_at_bottom() {
        // Menu bar 33, Dock 70 at the bottom.
        let i = info_for(&monitor(Rect { x: 0.0, y: 33.0, w: 1512.0, h: 879.0 }));
        assert_eq!(i.ground_y, 912.0);
        assert_eq!(i.monitor.work_area, Rect { x: 0.0, y: 33.0, w: 1512.0, h: 879.0 });
    }

    #[test]
    fn ground_is_screen_bottom_when_dock_on_side() {
        let i = info_for(&monitor(Rect { x: 70.0, y: 33.0, w: 1442.0, h: 949.0 }));
        assert_eq!(i.ground_y, 982.0);
    }
}
