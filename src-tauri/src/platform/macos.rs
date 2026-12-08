use std::ffi::c_void;
use std::ptr::{NonNull, null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, Ordering::Relaxed};

use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSScreen};
use objc2_core_foundation::{
    CGRect,
    CFArray, CFBoolean, CFDictionary, CFMachPort, CFNumber, CFRetained, CFRunLoop, CFString, CFType, kCFRunLoopCommonModes,
};
use objc2_core_graphics::{
    CGDisplayBounds, CGEvent, CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventTapOptions,
    CGEventTapPlacement, CGEventTapProxy, CGEventType, CGMainDisplayID, CGPreflightListenEventAccess,
    CGPreflightScreenCaptureAccess, CGRectMakeWithDictionaryRepresentation, CGRequestScreenCaptureAccess,
    CGWindowListCopyWindowInfo, CGWindowListOption, kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer, kCGWindowNumber,
    kCGWindowOwnerName, kCGWindowOwnerPID,
};
use objc2_foundation::{NSNumber, NSString};

use super::*;

pub struct MacOs;

/// Height of the primary screen: Cocoa's global y axis (bottom-left origin) flips around it.
fn primary_height() -> f64 {
    CGDisplayBounds(CGMainDisplayID()).size.height
}

impl PlatformAdapter for MacOs {
    fn monitors(&self) -> Vec<Monitor> {
        let Some(mtm) = MainThreadMarker::new() else {
            return Vec::new();
        };
        let screens = NSScreen::screens(mtm);
        // screens[0] is the primary screen (menu bar, global origin).
        let primary_h = screens.firstObject().map_or(0.0, |s| s.frame().size.height);
        let to_top_left = |r: objc2_foundation::NSRect| Rect {
            x: r.origin.x,
            y: primary_h - (r.origin.y + r.size.height),
            w: r.size.width,
            h: r.size.height,
        };
        let key = NSString::from_str("NSScreenNumber");
        screens
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let id = s
                    .deviceDescription()
                    .objectForKey(&key)
                    .and_then(|n| n.downcast::<NSNumber>().ok())
                    .map_or(i as u32, |n| n.unsignedIntValue());
                Monitor::new(id.to_string(), i == 0, to_top_left(s.frame()), to_top_left(s.visibleFrame()), s.backingScaleFactor())
            })
            .collect()
    }

    /// Bounds, owner name, pid and layer come back WITHOUT Screen Recording permission (only
    /// `kCGWindowName` needs it, macOS 10.15+), so we never need to ask for it to walk on windows.
    fn list_windows(&self) -> Option<Vec<WindowInfo>> {
        let opts = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
        let arr = CGWindowListCopyWindowInfo(opts, 0)?;
        // SAFETY: documented as an array of dictionaries with CFString keys.
        let arr: CFRetained<CFArray<CFDictionary<CFString, CFType>>> = unsafe { CFRetained::cast_unchecked(arr) };
        // SAFETY: framework constants.
        let (k_layer, k_pid, k_alpha, k_bounds, k_owner, k_num) =
            unsafe { (kCGWindowLayer, kCGWindowOwnerPID, kCGWindowAlpha, kCGWindowBounds, kCGWindowOwnerName, kCGWindowNumber) };
        let me = std::process::id() as i64;
        let mut out = Vec::new();
        for d in arr.iter() {
            let num = |k: &CFString| d.get(k).and_then(|v| v.downcast::<CFNumber>().ok());
            if num(k_layer).and_then(|n| n.as_i64()) != Some(0)
                || num(k_pid).and_then(|n| n.as_i64()) == Some(me)
                || num(k_alpha).and_then(|n| n.as_f64()) == Some(0.0)
            {
                continue;
            }
            let Some(bd) = d.get(k_bounds).and_then(|v| v.downcast::<CFDictionary>().ok()) else { continue };
            let mut r = CGRect::default();
            // SAFETY: `bd` is the window's bounds dictionary, `r` a valid out pointer.
            if !unsafe { CGRectMakeWithDictionaryRepresentation(Some(&bd), &mut r) } {
                continue;
            }
            out.push(WindowInfo {
                id: num(k_num).and_then(|n| n.as_i64()).unwrap_or(0) as u32,
                bounds: Rect { x: r.origin.x, y: r.origin.y, w: r.size.width, h: r.size.height },
                z: out.len() as u32,
                owner: d.get(k_owner).and_then(|v| v.downcast::<CFString>().ok()).map(|s| s.to_string()).unwrap_or_default(),
                full_screen: false,
            });
        }
        Some(out)
    }

    fn cursor_position(&self) -> (f64, f64) {
        let p = NSEvent::mouseLocation();
        (p.x, primary_height() - p.y)
    }

    fn set_click_through(&self, window: &tauri::WebviewWindow, ignore: bool) -> tauri::Result<()> {
        window.set_ignore_cursor_events(ignore)
    }

    fn input_activity(&self) -> Option<InputActivity> {
        // The TCC preflight is an XPC round trip (~1% CPU at 1 Hz): re-check every 10th call only.
        if INPUT_CALLS.fetch_add(1, Relaxed).is_multiple_of(10) {
            INPUT_OK.store(self.permission_status(PermissionKind::InputMonitoring) == PermissionState::Granted, Relaxed);
        }
        if !INPUT_OK.load(Relaxed) {
            return None;
        }
        if !TAP_STARTED.swap(true, Relaxed) {
            start_tap();
            return None; // counts start now
        }
        Some(InputActivity {
            keys_per_sec: KEYS.swap(0, Relaxed),
            mouse_per_sec: MOUSE.swap(0, Relaxed),
            // kCGAnyInputEventType = ~0. Needs no permission.
            idle_sec: CGEventSource::seconds_since_last_event_type(CGEventSourceStateID::CombinedSessionState, CGEventType(!0)),
        })
    }

    fn camera_or_mic_in_use(&self) -> bool {
        camera_in_use() || mic_in_use()
    }

    fn permission_status(&self, kind: PermissionKind) -> PermissionState {
        let yes_no = |b: bool| if b { PermissionState::Granted } else { PermissionState::Denied };
        match kind {
            // Preflight cannot tell "never asked" from "denied".
            PermissionKind::ScreenRecording => yes_no(CGPreflightScreenCaptureAccess()),
            // SAFETY: plain C call.
            PermissionKind::Accessibility => yes_no(unsafe { AXIsProcessTrusted() }),
            // SAFETY: plain C call.
            PermissionKind::InputMonitoring => match unsafe { IOHIDCheckAccess(HID_LISTEN_EVENT) } {
                0 => PermissionState::Granted,
                1 => PermissionState::Denied,
                _ if CGPreflightListenEventAccess() => PermissionState::Granted,
                _ => PermissionState::Unknown,
            },
        }
    }

    /// Shows the system prompt the first time; later calls only report (the user must flip the
    /// switch in System Settings). Screen Recording grants apply after the app relaunches.
    fn request_permission(&self, kind: PermissionKind) -> PermissionState {
        match kind {
            PermissionKind::ScreenRecording => {
                CGRequestScreenCaptureAccess();
            }
            PermissionKind::Accessibility => {
                // SAFETY: framework constant; the dictionary outlives the call.
                let key = unsafe { kAXTrustedCheckOptionPrompt };
                let opts = CFDictionary::<CFString, CFBoolean>::from_slices(&[key], &[CFBoolean::new(true)]);
                // SAFETY: valid CFDictionary.
                unsafe { AXIsProcessTrustedWithOptions(CFRetained::as_ptr(&opts).as_ptr().cast()) };
            }
            PermissionKind::InputMonitoring => {
                // SAFETY: plain C call.
                unsafe { IOHIDRequestAccess(HID_LISTEN_EVENT) };
            }
        }
        self.permission_status(kind)
    }

    fn open_permission_settings(&self, kind: PermissionKind) {
        let pane = match kind {
            PermissionKind::ScreenRecording => "Privacy_ScreenCapture",
            PermissionKind::Accessibility => "Privacy_Accessibility",
            PermissionKind::InputMonitoring => "Privacy_ListenEvent",
        };
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
        let _ = std::process::Command::new("/usr/bin/open").arg(url).spawn();
    }
}

// ---------- permissions FFI ----------

const HID_LISTEN_EVENT: u32 = 1; // kIOHIDRequestTypeListenEvent

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
    static kAXTrustedCheckOptionPrompt: &'static CFString;
}

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    /// Returns kIOHIDAccessTypeGranted 0, Denied 1, Unknown 2.
    fn IOHIDCheckAccess(request: u32) -> u32;
    fn IOHIDRequestAccess(request: u32) -> bool;
}

// ---------- input activity: listen-only event tap, counts only ----------

static TAP_STARTED: AtomicBool = AtomicBool::new(false);
static INPUT_OK: AtomicBool = AtomicBool::new(false);
static INPUT_CALLS: AtomicU32 = AtomicU32::new(0);
static TAP: AtomicPtr<CFMachPort> = AtomicPtr::new(null_mut());
static KEYS: AtomicU32 = AtomicU32::new(0);
static MOUSE: AtomicU32 = AtomicU32::new(0);

/// Privacy rule (PLAN.md §6): only the event TYPE is looked at, never its content.
unsafe extern "C-unwind" fn tap_callback(
    _proxy: CGEventTapProxy,
    ty: CGEventType,
    event: NonNull<CGEvent>,
    _user: *mut c_void,
) -> *mut CGEvent {
    match ty {
        CGEventType::KeyDown => {
            KEYS.fetch_add(1, Relaxed);
        }
        CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput => {
            // SAFETY: TAP is set before the run loop starts and the port lives forever.
            if let Some(port) = unsafe { TAP.load(Relaxed).as_ref() } {
                CGEvent::tap_enable(port, true);
            }
        }
        _ => {
            MOUSE.fetch_add(1, Relaxed);
        }
    }
    event.as_ptr()
}

fn start_tap() {
    let mask: u64 = [
        CGEventType::KeyDown,
        CGEventType::LeftMouseDown,
        CGEventType::RightMouseDown,
        CGEventType::OtherMouseDown,
        CGEventType::MouseMoved,
        CGEventType::LeftMouseDragged,
        CGEventType::RightMouseDragged,
        CGEventType::OtherMouseDragged,
        CGEventType::ScrollWheel,
    ]
    .iter()
    .fold(0, |m, t| m | 1 << t.0);
    std::thread::Builder::new()
        .name("deskat-input".into())
        .spawn(move || {
            // SAFETY: the callback is a valid `CGEventTapCallBack`; no user data.
            let port = unsafe {
                CGEvent::tap_create(
                    CGEventTapLocation::SessionEventTap,
                    CGEventTapPlacement::HeadInsertEventTap,
                    CGEventTapOptions::ListenOnly,
                    mask,
                    Some(tap_callback),
                    null_mut(),
                )
            };
            let Some(port) = port else {
                TAP_STARTED.store(false, Relaxed); // retry on a later tick
                return;
            };
            TAP.store(CFRetained::as_ptr(&port).as_ptr(), Relaxed);
            let Some(src) = CFMachPort::new_run_loop_source(None, Some(&port), 0) else { return };
            let Some(rl) = CFRunLoop::current() else { return };
            // SAFETY: framework constant.
            rl.add_source(Some(&src), unsafe { kCFRunLoopCommonModes });
            CGEvent::tap_enable(&port, true);
            CFRunLoop::run(); // forever; keeps `port` alive
        })
        .expect("spawn input thread");
}

// ---------- camera / microphone ----------

#[repr(C)]
struct PropAddr {
    selector: u32,
    scope: u32,
    element: u32,
}

const fn fourcc(s: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*s)
}
const SYSTEM_OBJECT: u32 = 1; // kAudioObjectSystemObject == kCMIOObjectSystemObject
const DEVICES: u32 = fourcc(b"dev#"); // k{Audio,CMIO}HardwarePropertyDevices
const RUNNING_SOMEWHERE: u32 = fourcc(b"gone"); // k{Audio,CMIO}DevicePropertyDeviceIsRunningSomewhere
const STREAMS: u32 = fourcc(b"stm#"); // kAudioDevicePropertyStreams
const SCOPE_GLOBAL: u32 = fourcc(b"glob");
const SCOPE_INPUT: u32 = fourcc(b"inpt");

#[link(name = "CoreMediaIO", kind = "framework")]
unsafe extern "C" {
    fn CMIOObjectGetPropertyDataSize(obj: u32, addr: *const PropAddr, qs: u32, q: *const c_void, size: *mut u32) -> i32;
    fn CMIOObjectGetPropertyData(
        obj: u32,
        addr: *const PropAddr,
        qs: u32,
        q: *const c_void,
        size: u32,
        used: *mut u32,
        data: *mut c_void,
    ) -> i32;
}

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
    fn AudioObjectGetPropertyDataSize(obj: u32, addr: *const PropAddr, qs: u32, q: *const c_void, size: *mut u32) -> i32;
    fn AudioObjectGetPropertyData(obj: u32, addr: *const PropAddr, qs: u32, q: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
}

/// Reads an array of u32 (object ids) or a single u32, with either HAL's getter pair.
fn get_u32s(cmio: bool, obj: u32, selector: u32, scope: u32) -> Vec<u32> {
    let a = PropAddr { selector, scope, element: 0 };
    let mut size = 0u32;
    // SAFETY: valid address and out pointers; the buffer below is `size` bytes.
    unsafe {
        let ok = if cmio {
            CMIOObjectGetPropertyDataSize(obj, &a, 0, null(), &mut size)
        } else {
            AudioObjectGetPropertyDataSize(obj, &a, 0, null(), &mut size)
        };
        if ok != 0 || size == 0 {
            return Vec::new();
        }
        let mut v = vec![0u32; size as usize / 4];
        let ok = if cmio {
            let mut used = 0;
            CMIOObjectGetPropertyData(obj, &a, 0, null(), size, &mut used, v.as_mut_ptr().cast())
        } else {
            AudioObjectGetPropertyData(obj, &a, 0, null(), &mut size, v.as_mut_ptr().cast())
        };
        if ok != 0 { Vec::new() } else { v }
    }
}

fn running(cmio: bool, dev: u32) -> bool {
    get_u32s(cmio, dev, RUNNING_SOMEWHERE, SCOPE_GLOBAL).first().is_some_and(|&r| r != 0)
}

fn camera_in_use() -> bool {
    get_u32s(true, SYSTEM_OBJECT, DEVICES, SCOPE_GLOBAL).into_iter().any(|d| running(true, d))
}

/// Only devices with input streams count. ponytail: a headset whose OUTPUT is playing reports
/// "running" too (same device); split by IO proc if that causes false meetings.
fn mic_in_use() -> bool {
    get_u32s(false, SYSTEM_OBJECT, DEVICES, SCOPE_GLOBAL)
        .into_iter()
        .any(|d| !get_u32s(false, d, STREAMS, SCOPE_INPUT).is_empty() && running(false, d))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Smoke test against the real OS: must not crash; prints what it sees.
    #[test]
    fn os_queries_do_not_crash() {
        let p = MacOs;
        let w = p.list_windows();
        println!("windows: {:?}", w.as_ref().map(|w| w.len()));
        if let Some(first) = w.and_then(|w| w.into_iter().next()) {
            println!("frontmost: {first:?}");
        }
        println!("meeting: {}", p.camera_or_mic_in_use());
        for k in [PermissionKind::ScreenRecording, PermissionKind::Accessibility, PermissionKind::InputMonitoring] {
            println!("{k:?}: {:?}", p.permission_status(k));
        }
    }
}
