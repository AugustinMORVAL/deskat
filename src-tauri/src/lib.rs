//! Backend side of the IPC contract v2 (src/types/ipc.ts).

mod hit;
mod platform;
mod store;
mod tray;

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use hit::{HitRegion, Regions};
use platform::{Monitor, Native, PermissionKind, PermissionState, PlatformAdapter, Rect, WindowInfo};

const CAPTURE_MAX: Duration = Duration::from_secs(10 * 60);

struct Overlay {
    label: String,
    frame: Rect,
    win: WebviewWindow,
    /// Current click-through state is the inverse of this.
    clickable: bool,
}

#[derive(Default)]
struct Hit {
    regions: Regions,
    capture_until: Option<Instant>,
}

/// Shared backend state (`app.state::<Backend>()`).
#[derive(Default)]
struct Backend {
    monitors: Mutex<Vec<Monitor>>,
    overlays: Mutex<Vec<Overlay>>,
    hit: Mutex<Hit>,
    paused: AtomicBool,
    quit_ready: AtomicBool,
    /// Re-send "world" on the next tick even if unchanged (new primary overlay, unpause).
    world_dirty: AtomicBool,
    /// Re-send "cursor" once at this time even if unchanged: a new primary overlay must learn where
    /// a resting cursor is (2 s after `overlay_info`, once its listeners are up).
    cursor_resend: Mutex<Option<Instant>>,
}

impl Backend {
    fn primary_label(&self) -> Option<String> {
        self.monitors.lock().unwrap().iter().find(|m| m.primary).map(|m| overlay_label(&m.id))
    }
}

fn overlay_label(monitor_id: &str) -> String {
    format!("overlay-{monitor_id}")
}

/// Emits to the overlay of the primary monitor (the one running the simulation).
fn emit_primary<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    if let Some(label) = app.state::<Backend>().primary_label() {
        let _ = app.emit_to(label.as_str(), event, payload);
    }
}

// ---------- overlay windows ----------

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
fn make_panel(win: &WebviewWindow, show: bool) -> tauri::Result<()> {
    use tauri_nspanel::objc2_app_kit::{NSWindowCollectionBehavior as B, NSWindowStyleMask};
    use tauri_nspanel::WebviewWindowExt;

    let panel = win.to_panel::<OverlayPanel>()?;
    panel
        .add_style_mask(NSWindowStyleMask::NonactivatingPanel)
        .map_err(|e| tauri::Error::Io(std::io::Error::other(format!("{e:?}"))))?;
    panel.set_collection_behavior(B::CanJoinAllSpaces | B::Stationary | B::IgnoresCycle);
    panel.set_has_shadow(false);
    if show {
        panel.show(); // orderFrontRegardless: visible without activating
    }
    Ok(())
}

fn create_overlay(app: &AppHandle, m: &Monitor, show: bool) -> tauri::Result<WebviewWindow> {
    // Perf harness: DESKAT_PERF=sleep|walk pins the cat (read by main.ts), =blank loads an empty
    // page (the WKWebView floor). Diagnostic only; unset in normal use.
    let url = match std::env::var("DESKAT_PERF") {
        Ok(v) if v == "blank" => WebviewUrl::App("perf-blank.html".into()),
        Ok(v) if v.starts_with("page:") => WebviewUrl::App(v[5..].into()), // TEMP-PERF
        Ok(v) => WebviewUrl::App(format!("index.html?perf={v}").into()),
        Err(_) => WebviewUrl::App("index.html".into()),
    };
    let win = WebviewWindowBuilder::new(app, overlay_label(&m.id), url)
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
    make_panel(&win, show)?;
    #[cfg(not(target_os = "macos"))]
    if show {
        win.show()?;
    }
    Ok(win)
}

fn destroy_overlay(app: &AppHandle, o: Overlay) {
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt;
        // Restore the NSWindow class first so Tauri can release it normally.
        if let Some(w) = app.get_webview_panel(&o.label).ok().and_then(|p| p.to_window()) {
            let _ = w.destroy();
            return;
        }
    }
    let _ = app;
    let _ = o.win.destroy();
}

fn show_overlays(app: &AppHandle, show: bool) {
    let st = app.state::<Backend>();
    for o in st.overlays.lock().unwrap().iter() {
        #[cfg(target_os = "macos")]
        {
            use tauri_nspanel::ManagerExt;
            if let Ok(p) = app.get_webview_panel(&o.label) {
                if show { p.show() } else { p.hide() }
                continue;
            }
        }
        let _ = if show { o.win.show() } else { o.win.hide() };
    }
}

/// Main thread only. Re-reads the screens; creates/destroys/repositions overlays and emits
/// "monitors-changed" when anything differs.
fn refresh_monitors(app: &AppHandle) {
    let mons = Native.monitors();
    let st = app.state::<Backend>();
    if mons.is_empty() || *st.monitors.lock().unwrap() == mons {
        return;
    }
    let show = !st.paused.load(Relaxed);
    let mut gone = Vec::new();
    {
        let mut ovs = st.overlays.lock().unwrap();
        let mut i = 0;
        while i < ovs.len() {
            match mons.iter().find(|m| overlay_label(&m.id) == ovs[i].label) {
                Some(m) => {
                    if ovs[i].frame != m.frame {
                        let w = &ovs[i].win;
                        let _ = w.set_position(LogicalPosition::new(m.frame.x, m.frame.y));
                        let _ = w.set_size(LogicalSize::new(m.frame.w, m.frame.h));
                        ovs[i].frame = m.frame;
                    }
                    i += 1;
                }
                None => gone.push(ovs.swap_remove(i)),
            }
        }
    }
    for o in gone {
        destroy_overlay(app, o);
    }
    for m in &mons {
        let label = overlay_label(&m.id);
        if st.overlays.lock().unwrap().iter().any(|o| o.label == label) {
            continue;
        }
        match create_overlay(app, m, show) {
            Ok(win) => st.overlays.lock().unwrap().push(Overlay { label, frame: m.frame, win, clickable: false }),
            Err(e) => eprintln!("deskat: overlay for monitor {} failed: {e}", m.id),
        }
    }
    *st.monitors.lock().unwrap() = mons.clone();
    st.world_dirty.store(true, Relaxed);
    let _ = app.emit("monitors-changed", mons);
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
struct CursorPos {
    x: f64,
    y: f64,
}

/// "cursor" goes out at the full 60 Hz within this many art px of a hit region (cat, toys; > the
/// overlay's TRACK_ART * 1.3 head-tracking range, so tracking/batting/stalking see every move at
/// any zoom), at least CURSOR_NEAR_MIN points, or while capture is on (drag, laser)...
const CURSOR_NEAR_ART: f64 = 700.0;
const CURSOR_NEAR_MIN: f64 = 450.0;
/// ...and on every Nth poll (~4 Hz) elsewhere: enough for the brain (1-2 s ticks), the "cursor is
/// around / idle" timers and a far head turn, at 1/15 of the IPC cost (each emit is a script
/// evaluation in the webview, ~2 ms of CPU across the processes).
const CURSOR_FAR_EVERY: u32 = 15;

/// §2 rule 4: ~60 Hz cursor poll. Per overlay: interactive iff the cursor is inside it and over
/// an opaque region pixel (or capture is on); click-through toggled only on change. Also emits
/// "cursor" when it moved, and checks the screens once a second on the main thread.
fn spawn_poller(app: AppHandle) {
    std::thread::Builder::new()
        .name("deskat-poll".into())
        .spawn(move || {
            let p = Native;
            let st = app.state::<Backend>();
            let mut last = (f64::NAN, f64::NAN);
            let mut tick: u32 = 0;
            // Perf harness: DESKAT_PERF_CURSOR=far|near replaces the real cursor with one circling far
            // from / around the cat, to measure the cost of cursor traffic without touching the mouse.
            let synthetic = std::env::var("DESKAT_PERF_CURSOR").ok();
            loop {
                std::thread::sleep(Duration::from_millis(16));
                tick = tick.wrapping_add(1);
                if tick.is_multiple_of(60) {
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || refresh_monitors(&a));
                }
                if st.paused.load(Relaxed) {
                    continue;
                }
                let (cx, cy) = synthetic.as_deref().map_or_else(|| p.cursor_position(), |mode| fake_cursor(&st, mode, tick));
                {
                    let mut r = st.cursor_resend.lock().unwrap();
                    if r.is_some_and(|t| Instant::now() >= t) {
                        *r = None;
                        last = (f64::NAN, f64::NAN);
                    }
                }
                let (active, near) = {
                    let mut h = st.hit.lock().unwrap();
                    if h.capture_until.is_some_and(|t| Instant::now() >= t) {
                        h.capture_until = None;
                    }
                    let capture = h.capture_until.is_some();
                    (capture || h.regions.hit(cx, cy), capture || h.regions.near(cx, cy, CURSOR_NEAR_ART, CURSOR_NEAR_MIN))
                };
                // Each emit is a script evaluation in the webview: full rate only where the cat can
                // react to it; the last position always gets through on a later tick.
                if (cx, cy) != last && (near || tick.is_multiple_of(CURSOR_FAR_EVERY)) {
                    last = (cx, cy);
                    emit_primary(&app, "cursor", CursorPos { x: cx, y: cy });
                }
                // Window setters only post to the event loop (never block), so calling them under
                // the lock cannot deadlock with the main thread.
                for o in st.overlays.lock().unwrap().iter_mut() {
                    let want = active && o.frame.contains(cx, cy);
                    if want != o.clickable {
                        o.clickable = want;
                        let _ = p.set_click_through(&o.win, !want);
                    }
                }
            }
        })
        .expect("spawn poller");
}

/// Perf harness cursor (DESKAT_PERF_CURSOR): "near" = a 150 pt circle around the cat, "far" = a
/// 300 pt circle around the primary screen's centre, anything else = parked there (ignores the
/// real mouse, so a measurement is not skewed by whoever is using the machine).
fn fake_cursor(st: &Backend, mode: &str, tick: u32) -> (f64, f64) {
    let a = if mode == "near" || mode == "far" { f64::from(tick) * 0.05 } else { 0.0 };
    let (cx, cy, r) = match (mode == "near", st.hit.lock().unwrap().regions.centre("cat")) {
        (true, Some((x, y))) => (x, y, 150.0),
        _ => st.monitors.lock().unwrap().iter().find(|m| m.primary).map_or((500.0, 400.0, 300.0), |m| (m.frame.x + m.frame.w / 2.0, m.frame.y + m.frame.h / 3.0, 300.0)),
    };
    (cx + r * a.cos(), cy + r * a.sin())
}

// ---------- world + input activity ----------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorldSnapshot {
    windows: Vec<WindowInfo>,
    windows_permission: PermissionState,
    full_screen_monitors: Vec<String>,
    meeting: bool,
}

/// ~4 Hz world refresh off the main thread ("world" only when changed), 1 Hz camera/mic and
/// "input-activity".
fn spawn_world(app: AppHandle) {
    std::thread::Builder::new()
        .name("deskat-world".into())
        .spawn(move || {
            let p = Native;
            let st = app.state::<Backend>();
            let mut last: Option<WorldSnapshot> = None;
            let mut meeting = false;
            let mut tick: u32 = 0;
            loop {
                std::thread::sleep(Duration::from_millis(250));
                let second = tick.is_multiple_of(4);
                tick = tick.wrapping_add(1);
                let paused = st.paused.load(Relaxed);
                if second {
                    let activity = p.input_activity(); // also resets the counters
                    if let (Some(a), false) = (activity, paused) {
                        emit_primary(&app, "input-activity", a);
                    }
                }
                if paused {
                    continue;
                }
                if second {
                    meeting = p.camera_or_mic_in_use();
                }
                let monitors = st.monitors.lock().unwrap().clone();
                // The window list needs no permission for bounds/owner (see macos.rs), so
                // "granted" means "the OS gave us the list".
                let (mut windows, windows_permission) = match p.list_windows() {
                    Some(w) => (w, PermissionState::Granted),
                    None => (Vec::new(), PermissionState::Denied),
                };
                let full_screen_monitors = platform::mark_full_screen(&mut windows, &monitors);
                let snap = WorldSnapshot { windows, windows_permission, full_screen_monitors, meeting };
                if st.world_dirty.swap(false, Relaxed) || last.as_ref() != Some(&snap) {
                    emit_primary(&app, "world", &snap);
                    last = Some(snap);
                }
            }
        })
        .expect("spawn world");
}

// ---------- commands ----------

#[derive(Serialize)]
struct OverlayInfo {
    monitor: Monitor,
    monitors: Vec<Monitor>,
}

#[tauri::command]
fn overlay_info(window: WebviewWindow, st: tauri::State<Backend>) -> Result<OverlayInfo, String> {
    let monitors = st.monitors.lock().unwrap().clone();
    let monitor = monitors
        .iter()
        .find(|m| overlay_label(&m.id) == window.label())
        .cloned()
        .ok_or_else(|| format!("{} is not an overlay window", window.label()))?;
    if monitor.primary {
        st.world_dirty.store(true, Relaxed); // its listeners are up now: send the world again
        *st.cursor_resend.lock().unwrap() = Some(Instant::now() + Duration::from_secs(2));
    }
    Ok(OverlayInfo { monitor, monitors })
}

#[tauri::command]
fn set_hit_regions(st: tauri::State<Backend>, regions: Vec<HitRegion>) -> Result<(), String> {
    st.hit.lock().unwrap().regions.replace(&regions)
}

#[tauri::command]
fn set_capture(st: tauri::State<Backend>, on: bool) {
    st.hit.lock().unwrap().capture_until = on.then(|| Instant::now() + CAPTURE_MAX);
}

#[tauri::command]
fn permissions() -> std::collections::HashMap<PermissionKind, PermissionState> {
    [PermissionKind::ScreenRecording, PermissionKind::Accessibility, PermissionKind::InputMonitoring]
        .into_iter()
        .map(|k| (k, Native.permission_status(k)))
        .collect()
}

#[tauri::command]
fn request_permission(kind: PermissionKind) -> PermissionState {
    Native.request_permission(kind)
}

#[tauri::command]
fn open_permission_settings(kind: PermissionKind) {
    Native.open_permission_settings(kind);
}

#[tauri::command]
fn ready_to_quit(st: tauri::State<Backend>) {
    st.quit_ready.store(true, Relaxed);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    builder
        .plugin(tauri_plugin_autostart::Builder::new().macos_launcher(tauri_plugin_autostart::MacosLauncher::LaunchAgent).build())
        .manage(Backend::default())
        .invoke_handler(tauri::generate_handler![
            overlay_info,
            set_hit_regions,
            set_capture,
            permissions,
            request_permission,
            open_permission_settings,
            ready_to_quit,
            tray::set_menu_state,
            store::load_state,
            store::save_state,
            store::load_settings,
            store::save_settings,
            store::reset_state,
        ])
        .setup(|app| {
            // §2 rule 2: no Dock icon, no Cmd-Tab entry.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let handle = app.handle().clone();
            refresh_monitors(&handle); // setup runs on the main thread
            if app.state::<Backend>().overlays.lock().unwrap().is_empty() {
                return Err("no monitor found".into());
            }
            tray::build(&handle)?;
            spawn_poller(handle.clone());
            spawn_world(handle);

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
