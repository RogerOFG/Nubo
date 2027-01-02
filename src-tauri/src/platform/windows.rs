// Windows: Win32 for the island window and the cursor, %APPDATA% for files.

use std::collections::HashMap;
use std::os::windows::io::RawHandle;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use tauri::{AppHandle, Manager, WebviewWindow};

use ::windows::core::{w, BOOL, HSTRING, PCWSTR, PWSTR};
use ::windows::Win32::Foundation::{
    CloseHandle, HANDLE, HLOCAL, HWND, LPARAM, LRESULT, LocalFree, POINT, RPC_E_CHANGED_MODE, WPARAM,
};
use ::windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
};
use ::windows::Win32::Security::{
    GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use ::windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use ::windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use ::windows::Win32::System::Ole::RevokeDragDrop;
use ::windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
use ::windows::Win32::System::Registry::{RegGetValueW, HKEY_CLASSES_ROOT, RRF_RT_REG_SZ};
use ::windows::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
};
use ::windows::Win32::System::SystemInformation::{GetLocalTime, GetTickCount};
use ::windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use ::windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyboardLayoutList, GetLastInputInfo, MapVirtualKeyExW, ToUnicodeEx, HKL, LASTINPUTINFO, MAPVK_VK_TO_VSC,
    VK_CONTROL, VK_ESCAPE, VK_LBUTTON, VK_MENU, VK_SHIFT,
};
use ::windows::Win32::UI::Shell::{
    ShellExecuteExW, SHELLEXECUTEINFOW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetClassNameW, GetCursorPos,
    GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId,
    IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos,
    ShowWindowAsync, HWND_TOP, SWP_ASYNCWINDOWPOS, SWP_NOMOVE, SWP_NOSIZE,
    GWL_EXSTYLE, GW_OWNER, SW_RESTORE, SW_SHOW, SW_SHOWNORMAL, WS_EX_APPWINDOW, WS_EX_NOACTIVATE,
    WS_EX_LAYERED, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};

use super::LocalTime;
use crate::session_window::{self, Proc};

/// File name of the Claude Code relay.
pub const HOOK_EXE: &str = "nubo-hook.exe";

/// Environment variable holding the home directory.
pub const HOME_VAR: &str = "USERPROFILE";

/// Keeps spawned helpers from flashing a console window.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Whether Windows launched this process with an MSIX package identity.
pub fn is_packaged() -> bool {
    use ::windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use ::windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;

    let mut length = 0;
    // A null buffer only asks Windows for the required size.
    unsafe { GetCurrentPackageFullName(&mut length, None) == ERROR_INSUFFICIENT_BUFFER }
}

// ── Files ─────────────────────────────────────────────────────────────────────

/// %APPDATA%\Nubo — preferences.
pub fn config_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Nubo")
}

/// %LOCALAPPDATA%\Nubo — where nubo-hook.exe, the inbox and the log live.
pub fn local_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Nubo")
}

/// Where a saved image goes, best first: Pictures (also where OneDrive moves
/// it), then Downloads and the profile folder. The caller takes the first one
/// that exists. Read from the environment rather than the Known Folders API: a
/// relocated Pictures folder falls back to Downloads, which is fine for a PNG.
pub fn picture_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    if let Some(home) = &home {
        dirs.push(home.join("Pictures"));
    }
    if let Some(onedrive) = std::env::var_os("OneDrive").map(PathBuf::from) {
        dirs.push(onedrive.join("Pictures"));
    }
    if let Some(home) = home {
        dirs.push(home.join("Downloads"));
        dirs.push(home);
    }
    dirs
}

/// Creates `dir` and restricts its DACL (no inheritance) to LocalSystem,
/// Administrators, and the current user SID so shared directories cannot be swapped.
pub fn ensure_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let Some(sid) = current_user_sid() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "cannot resolve current user SID",
        ));
    };
    let sddl = HSTRING::from(format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{sid})"));
    let path_wide = HSTRING::from(dir.as_os_str());
    unsafe {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string()))?;

        let mut present = BOOL(0);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut defaulted = BOOL(0);
        let res = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
        let win_err = if res.is_ok() && present.as_bool() && !dacl.is_null() {
            SetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(dacl),
                None,
            )
        } else {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "security descriptor has no DACL",
            ));
        };
        let _ = LocalFree(Some(HLOCAL(sd.0)));
        if win_err.0 != 0 {
            return Err(std::io::Error::from_raw_os_error(win_err.0 as i32));
        }
    }
    Ok(())
}

/// Nothing to set up before the webview starts.
pub fn prepare_environment() {}

/// All of Nubo's webviews share one environment. Keep this per-installation
/// override consistent for both startup windows and those built afterward.
pub fn software_webview_rendering() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| local_dir().join("webview-software-rendering").is_file())
}

pub fn local_time() -> LocalTime {
    let t = unsafe { GetLocalTime() };
    LocalTime {
        year: t.wYear.into(),
        month: t.wMonth.into(),
        day: t.wDay.into(),
        hour: t.wHour.into(),
        minute: t.wMinute.into(),
        second: t.wSecond.into(),
    }
}

// ── Processes ─────────────────────────────────────────────────────────────────

/// Spawned helpers must never flash a console window.
pub fn no_console(cmd: &mut Command) -> &mut Command {
    cmd.creation_flags(CREATE_NO_WINDOW)
}

pub fn open_url(url: &str) {
    let _ = no_console(Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", url]))
        .spawn();
}

/// Whether an app on this computer registered the URL scheme (`whatsapp`…), so
/// `open_url` on one of its links reaches that app instead of a "pick an app"
/// prompt. Every registered scheme carries an empty "URL Protocol" value; a
/// Microsoft Store app's is written there too, for as long as it is installed.
pub fn handles_scheme(scheme: &str) -> bool {
    let key = HSTRING::from(scheme);
    unsafe {
        RegGetValueW(HKEY_CLASSES_ROOT, PCWSTR(key.as_ptr()), w!("URL Protocol"), RRF_RT_REG_SZ, None, None, None)
    }
    .is_ok()
}

pub fn reveal_folder(path: &str) {
    let _ = Command::new("explorer").arg(path).spawn();
}

/// Our own `where`: walks %PATH% against %PATHEXT%, no shell involved.
/// Rust quotes arguments correctly for `.cmd`/`.bat` targets since 1.77, so
/// spawning `code.cmd` directly is safe.
pub fn find_on_path(stem: &str) -> Option<PathBuf> {
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let dirs = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&dirs) {
        for ext in exts.split(';').filter(|e| !e.is_empty()) {
            let candidate = dir.join(format!("{stem}{}", ext.to_lowercase()));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Where a CLI such as `codex` or `claude` may be, best first: %PATH% (the
/// .exe or npm's .cmd), then npm's global folder, the Volta / Bun / pnpm ones
/// and the native installers' %USERPROFILE%\.local\bin. Rust quotes arguments
/// safely for a `.cmd` (see find_on_path).
pub fn cli_candidates(name: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = find_on_path(name).into_iter().collect();
    let var = |k: &str| std::env::var_os(k).map(PathBuf::from).filter(|p| p.is_absolute());
    if let Some(appdata) = var("APPDATA") {
        out.push(appdata.join("npm").join(format!("{name}.cmd")));
    }
    if let Some(local) = var("LOCALAPPDATA") {
        out.push(local.join("Volta").join("bin").join(format!("{name}.exe")));
        out.push(local.join("pnpm").join(format!("{name}.cmd")));
    }
    if let Some(home) = var("USERPROFILE") {
        out.push(home.join(".bun").join("bin").join(format!("{name}.exe")));
        out.push(home.join(".local").join("bin").join(format!("{name}.exe")));
    }
    out.retain(|p| p.is_file());
    out
}

// ── Who we are ────────────────────────────────────────────────────────────────
//
// Named pipes share one machine-wide namespace, so the SID in the name is what
// keeps two accounts on the same machine from ever meeting on `nubo-*`.
// nubo-hook computes the same string (hook/src/win.rs) and additionally checks
// that the process serving the pipe really is us.

/// The SID of the account this process runs as, as `S-1-5-21-…`.
pub fn current_user_sid() -> Option<String> {
    unsafe { process_user_sid(GetCurrentProcess()) }
}

unsafe fn process_user_sid(process: HANDLE) -> Option<String> {
    let mut token = HANDLE::default();
    OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;

    // First call sizes the buffer, second fills it.
    let mut needed = 0u32;
    let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
    if needed == 0 {
        let _ = CloseHandle(token);
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = GetTokenInformation(
        token,
        TokenUser,
        Some(buf.as_mut_ptr().cast()),
        needed,
        &mut needed,
    )
    .is_ok();
    let _ = CloseHandle(token);
    if !ok {
        return None;
    }

    let user = &*(buf.as_ptr() as *const TOKEN_USER);
    let mut text = PWSTR::null();
    ConvertSidToStringSidW(user.User.Sid, &mut text).ok()?;
    let sid = text.to_string().ok();
    let _ = LocalFree(Some(HLOCAL(text.0 as *mut _)));
    sid
}

// The display name only feeds Nubo's greeting (identity.rs). The calls are
// declared here by hand, with their documented C signatures, so they need no
// extra `windows` crate features.
#[link(name = "secur32")]
extern "system" {
    fn GetUserNameExW(name_format: i32, name_buffer: *mut u16, size: *mut u32) -> u8;
}

#[link(name = "netapi32")]
extern "system" {
    fn NetUserGetInfo(server: *const u16, user: *const u16, level: u32, buffer: *mut *mut u8) -> u32;
    fn NetApiBufferFree(buffer: *mut core::ffi::c_void) -> u32;
}

/// EXTENDED_NAME_FORMAT::NameDisplay.
const NAME_DISPLAY: i32 = 3;

/// The account's display name ("Louis Raille"): the directory's for a domain
/// or Entra account, else the local account's "Full name", else nothing.
pub fn user_full_name() -> Option<String> {
    directory_display_name().or_else(local_full_name).filter(|n| !n.trim().is_empty())
}

fn directory_display_name() -> Option<String> {
    let mut buf = [0u16; 256];
    let mut size = buf.len() as u32;
    // On success `size` is the length copied, without the terminating null.
    let ok = unsafe { GetUserNameExW(NAME_DISPLAY, buf.as_mut_ptr(), &mut size) } != 0;
    if !ok || size as usize > buf.len() {
        return None;
    }
    String::from_utf16(&buf[..size as usize]).ok()
}

fn local_full_name() -> Option<String> {
    let user = std::env::var("USERNAME").ok().filter(|u| !u.is_empty())?;
    let wide: Vec<u16> = user.encode_utf16().chain(std::iter::once(0)).collect();
    let mut info: *mut u8 = std::ptr::null_mut();
    // Level 10 is USER_INFO_10 { name, comment, usr_comment, full_name }, four
    // wide-string pointers; any user may read it about themselves.
    let status = unsafe { NetUserGetInfo(std::ptr::null(), wide.as_ptr(), 10, &mut info) };
    if status != 0 || info.is_null() {
        return None;
    }
    unsafe {
        let full = *(info as *const *const u16).add(3);
        let text = if full.is_null() {
            None
        } else {
            let mut len = 0usize;
            while len < 256 && *full.add(len) != 0 {
                len += 1;
            }
            String::from_utf16(std::slice::from_raw_parts(full, len)).ok()
        };
        NetApiBufferFree(info.cast());
        text
    }
}

// ── Cursor ────────────────────────────────────────────────────────────────────

/// The 60 Hz poll reads the cursor and flips click-through from it.
pub const CURSOR_POLL: bool = true;

/// Cursor position in physical screen pixels.
pub fn cursor_physical() -> Option<(f64, f64)> {
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x as f64, p.y as f64))
}

/// How long since the last key or mouse movement anywhere, or None when Windows does not say.
pub fn idle_time() -> Option<std::time::Duration> {
    let mut last = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    unsafe { GetLastInputInfo(&mut last) }.as_bool().then(|| {
        // Both count milliseconds since the start and wrap together.
        let now = unsafe { GetTickCount() };
        std::time::Duration::from_millis(now.wrapping_sub(last.dwTime).into())
    })
}

/// Whether this session is on the lock screen. When Windows does not say, it is not.
pub fn session_locked() -> bool {
    let (mut data, mut size) = (PWSTR::null(), 0u32);
    let asked = unsafe { WTSQuerySessionInformationW(None, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut data, &mut size) };
    if asked.is_err() || data.is_null() {
        return false;
    }
    let mut locked = false;
    if size as usize >= std::mem::size_of::<WTSINFOEXW>() {
        // SAFETY: Windows filled at least one WTSINFOEXW; read without assuming its alignment.
        let info = unsafe { std::ptr::read_unaligned(data.0.cast::<WTSINFOEXW>()) };
        locked = info.Level == 1 && unsafe { info.Data.WTSInfoExLevel1.SessionFlags } == WTS_SESSIONSTATE_LOCK as i32;
    }
    unsafe { WTSFreeMemory(data.0.cast()) };
    locked
}

/// True while the left mouse button is held — the only signal we get that a
/// drag might be in flight before it reaches the window.
pub fn escape_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0 }
}

pub fn left_button_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

// ── Island window ─────────────────────────────────────────────────────────────

fn hwnd_of(win: &WebviewWindow) -> Option<HWND> {
    let raw = win.hwnd().ok()?.0 as isize;
    if raw == 0 {
        return None;
    }
    Some(HWND(raw as *mut _))
}

/// Keeps the settings window from showing the "no drop" cursor.
///
/// wry installs its drop target by walking the webview's child windows **once**,
/// when the webview is created. WebView2 creates `Chrome_RenderWidgetHostHWND`
/// later and registers its own target on it; being the innermost window, that one
/// wins, and since the page has no HTML5 drop handler it refuses everything.
/// Revoking it makes OLE fall through to wry's target. The island is the other
/// way round: it takes drops through WebView2's own target (see webview_drop.rs),
/// so its windows are left alone.
///
/// Cheap and idempotent, so it is simply re-run whenever a drag might be starting.
pub fn unblock_webview_drops(app: &AppHandle) {
    let Some(win) = app.get_webview_window("settings") else { return };
    let Some(hwnd) = hwnd_of(&win) else { return };
    unsafe {
        let _ = EnumChildWindows(Some(hwnd), Some(revoke_render_widget), LPARAM(0));
    }
}

unsafe extern "system" fn revoke_render_widget(hwnd: HWND, _: LPARAM) -> BOOL {
    let mut name = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut name) };
    if len > 0 {
        let class = String::from_utf16_lossy(&name[..len as usize]);
        if class == "Chrome_RenderWidgetHostHWND" {
            let _ = unsafe { RevokeDragDrop(hwnd) };
        }
    }
    true.into()
}

/// WS_EX_NOACTIVATE keeps clicks from stealing focus; WS_EX_TOOLWINDOW keeps the
/// island out of Alt-Tab.
pub fn make_non_activating(win: &WebviewWindow) {
    let Some(hwnd) = hwnd_of(win) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let mut want = overlay_bits(ex | WS_EX_NOACTIVATE.0 as isize);
        // Keep the island's layered surface through both pointer states.
        // Toggling layering would make DWM rebuild the WebView's surface.
        if win.label() == crate::island::WINDOW_LABEL {
            want |= WS_EX_LAYERED.0 as isize;
        }
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
    }
}

/// The transparent panel paints its own outline. Suppress the compositor's
/// border and the standard caption, which Windows can paint independently.
pub fn disable_island_frame(win: &WebviewWindow) {
    use ::windows::Win32::Graphics::Dwm::{
        DWMNCRP_DISABLED, DWMWA_BORDER_COLOR, DWMWA_NCRENDERING_POLICY, DwmSetWindowAttribute,
    };
    use ::windows::Win32::UI::Shell::SetWindowSubclass;
    use ::windows::Win32::UI::WindowsAndMessaging::{
        GWL_STYLE, SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
    };

    let Some(hwnd) = hwnd_of(win) else { return };
    let policy = DWMNCRP_DISABLED.0;
    let result = unsafe {
        DwmSetWindowAttribute(
            hwnd, DWMWA_NCRENDERING_POLICY, (&policy as *const i32).cast(),
            std::mem::size_of_val(&policy) as u32,
        )
    };
    match result {
        Ok(()) => crate::log::event("island", crate::log::Level::Ok, "nc_rendering_off", &[]),
        // Nubo draws without it: not a failure.
        Err(err) => crate::log::event("island", crate::log::Level::Warn, "nc_rendering_unavailable", &[("err", &err)]),
    }
    unsafe {
        if !SetWindowSubclass(hwnd, Some(island_frame_proc), 1, 0).as_bool() {
            crate::log::event("island", crate::log::Level::Error, "frame_handler_failed", &[]);
        }
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let bare = island_frame_style(style);
        let extended = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let bare_extended = island_extended_frame_style(extended);
        if bare != style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, bare as isize);
        }
        if bare_extended != extended {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, bare_extended as isize);
        }
        if bare != style || bare_extended != extended {
            let _ = SetWindowPos(
                hwnd, None, 0, 0, 0, 0,
                SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            );
        }
    }
    const DWMWA_COLOR_NONE: u32 = 0xffff_fffe;
    let result = unsafe {
        DwmSetWindowAttribute(
            hwnd, DWMWA_BORDER_COLOR, (&DWMWA_COLOR_NONE as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    };
    match result {
        Ok(()) => crate::log::event("island", crate::log::Level::Ok, "border_suppressed", &[]),
        // Older Windows has no border colour: nothing to suppress.
        Err(err) => crate::log::event("island", crate::log::Level::Warn, "border_unavailable", &[("err", &err)]),
    }
}

fn island_frame_style(style: u32) -> u32 {
    use ::windows::Win32::UI::WindowsAndMessaging::{
        WS_CAPTION, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_SYSMENU, WS_THICKFRAME,
    };
    style & !(WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX).0
}

fn island_extended_frame_style(style: u32) -> u32 {
    use ::windows::Win32::UI::WindowsAndMessaging::{
        WS_EX_CLIENTEDGE, WS_EX_DLGMODALFRAME, WS_EX_STATICEDGE, WS_EX_WINDOWEDGE,
    };
    style & !(WS_EX_CLIENTEDGE | WS_EX_DLGMODALFRAME | WS_EX_STATICEDGE | WS_EX_WINDOWEDGE).0
}

unsafe extern "system" fn island_frame_proc(
    hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, subclass: usize, _: usize,
) -> LRESULT {
    use ::windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use ::windows::Win32::UI::WindowsAndMessaging::{
        GWL_STYLE, STYLESTRUCT, WM_NCACTIVATE, WM_NCCALCSIZE, WM_NCDESTROY, WM_NCPAINT,
        WM_STYLECHANGING,
    };

    match msg {
        WM_STYLECHANGING => {
            // The windowing library can reconstruct the styles. Strip the
            // frame bits before Windows applies the updated values.
            if let Some(styles) = unsafe { (lparam.0 as *mut STYLESTRUCT).as_mut() } {
                match wparam.0 as isize {
                    kind if kind == GWL_STYLE.0 as isize => styles.styleNew = island_frame_style(styles.styleNew),
                    kind if kind == GWL_EXSTYLE.0 as isize => styles.styleNew = island_extended_frame_style(styles.styleNew),
                    _ => {}
                }
            }
        }
        // The whole HWND is client area. Activation still proceeds, but the
        // default handler must not repaint a standard active/inactive title.
        WM_NCCALCSIZE | WM_NCPAINT => return LRESULT(0),
        WM_NCACTIVATE => return unsafe { DefSubclassProc(hwnd, msg, wparam, LPARAM(-1)) },
        WM_NCDESTROY => { let _ = unsafe { RemoveWindowSubclass(hwnd, Some(island_frame_proc), subclass) }; }
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

#[cfg(test)]
#[test]
fn island_frame_style_removes_only_standard_decorations() {
    use ::windows::Win32::UI::WindowsAndMessaging::{
        WS_CAPTION, WS_CLIPSIBLINGS, WS_SYSMENU, WS_THICKFRAME, WS_VISIBLE,
        WS_EX_CLIENTEDGE, WS_EX_WINDOWEDGE,
    };
    let client = (WS_VISIBLE | WS_CLIPSIBLINGS).0;
    let classic = client | (WS_CAPTION | WS_SYSMENU | WS_THICKFRAME).0;
    assert_eq!(island_frame_style(classic), client);
    assert_eq!(island_frame_style(client), client);
    let overlay = (WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW).0;
    assert_eq!(island_extended_frame_style(overlay | (WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE).0), overlay);
}

/// Temporarily allow activation so a text field inside the island can be typed in.
pub fn set_activating(win: &WebviewWindow, activating: bool) {
    let Some(hwnd) = hwnd_of(win) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = overlay_bits(if activating {
            ex & !(WS_EX_NOACTIVATE.0 as isize)
        } else {
            ex | WS_EX_NOACTIVATE.0 as isize
        });
        if want != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        }
    }
}

/// An overlay, not an app: a tool window without WS_EX_APPWINDOW, so no taskbar
/// (Windows' own, or a replacement like Bloom) and no Alt+Tab lists it.
fn overlay_bits(ex: isize) -> isize {
    (ex | WS_EX_TOOLWINDOW.0 as isize) & !(WS_EX_APPWINDOW.0 as isize)
}

/// Click-through on or off. The windowing layer rebuilds the extended style
/// from its own flags when it does this, dropping the overlay bits, so they are
/// put back right after, queued on the UI thread behind that change (the cursor
/// polls call this from their own threads).
pub fn set_click_through(win: &WebviewWindow, ignore: bool) {
    if win.label() == crate::island::WINDOW_LABEL {
        let w = win.clone();
        let _ = win.run_on_main_thread(move || {
            let Some(hwnd) = hwnd_of(&w) else { return };
            let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
            let want = island_input_style(overlay_bits(ex), ignore);
            if want != ex {
                // Tao's setter rewrites both styles and issues
                // SWP_FRAMECHANGED, which can repaint the whole native frame.
                unsafe { SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want); }
            }
        });
        return;
    }
    let _ = win.set_ignore_cursor_events(ignore);
    let w = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Some(hwnd) = hwnd_of(&w) else { return };
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let want = overlay_bits(ex);
            if want != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
            }
        }
    });
}

fn island_input_style(ex: isize, ignore: bool) -> isize {
    let input = WS_EX_TRANSPARENT.0 as isize;
    if ignore { ex | input } else { ex & !input }
}

#[cfg(test)]
#[test]
fn island_hit_testing_keeps_the_layered_surface_and_other_extended_styles() {
    let base = (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_APPWINDOW | WS_EX_LAYERED).0 as isize;
    let input = WS_EX_TRANSPARENT.0 as isize;
    let ignored = island_input_style(base, true);
    assert_eq!(ignored, base | input);
    assert_eq!(island_input_style(ignored, true), ignored);
    assert_eq!(island_input_style(ignored, false), base);
    assert_eq!(island_input_style(base, false), base);
}

/// Click-through here is the poll's WS_EX_TRANSPARENT toggle, not a region.
pub fn set_input_region(_win: &WebviewWindow, _rect: Option<(f64, f64, f64, f64)>) {}

/// The cursor poll already parks itself with the island (island.rs): nothing to do.
pub fn set_pointer_watch(_active: bool) {}

/// `set_position` already places a Win32 window on the right display.
pub fn pin_to_monitor(_win: &WebviewWindow, _x: i32, _y: i32) {}

/// Changes the position and size of the undecorated island in the same Win32 operation.
pub fn set_island_bounds(win: &WebviewWindow, x: i32, y: i32, width: u32, height: u32) -> bool {
    use ::windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};

    let Some(hwnd) = hwnd_of(win) else { return false };
    unsafe { SetWindowPos(hwnd, None, x, y, width as i32, height as i32, SWP_NOACTIVATE | SWP_NOZORDER).is_ok() }
}

/// Limits both the visible area and mouse input without moving the WebView.
pub fn set_island_region(win: &WebviewWindow, rect: Option<(i32, i32, i32, i32)>) -> bool {
    use ::windows::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject, SetWindowRgn};

    let Some(hwnd) = hwnd_of(win) else { return false };
    unsafe {
        let Some((left, top, right, bottom)) = rect else {
            return SetWindowRgn(hwnd, None, true) != 0;
        };
        let region = CreateRectRgn(left, top, right, bottom);
        if region.is_invalid() { return false; }
        if SetWindowRgn(hwnd, Some(region), true) != 0 {
            // Windows takes ownership on success.
            true
        } else {
            let _ = DeleteObject(region.into());
            false
        }
    }
}

// ── Session windows ("Open terminal") ─────────────────────────────────────────
//
// See session_window.rs: the relay's ancestors lead to the terminal or editor
// window a Claude Code session runs in.

/// The process on the other end of a relay connection.
pub fn pipe_client_pid(handle: RawHandle) -> Option<u32> {
    let mut pid = 0u32;
    unsafe { GetNamedPipeClientProcessId(HANDLE(handle), &mut pid).ok()? };
    (pid != 0).then_some(pid)
}

/// True when the named pipe client belongs to the same user SID as this process.
pub fn pipe_client_is_same_user(handle: RawHandle) -> bool {
    let Some(mine) = current_user_sid() else { return false };
    let Some(pid) = pipe_client_pid(handle) else { return false };
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let theirs = process_user_sid(process);
        let _ = CloseHandle(process);
        theirs.as_deref() == Some(mine.as_str())
    }
}

/// Creates a named pipe instance with an explicit owner-restricted DACL
/// (`SYSTEM`, `Administrators`, and the current user SID — no `Everyone`).
pub fn create_private_pipe(
    name: &str,
    first_instance: bool,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    let Some(sid) = current_user_sid() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "cannot resolve current user SID",
        ));
    };
    let sddl = HSTRING::from(format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{sid})"));
    let mut sd = PSECURITY_DESCRIPTOR::default();
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string()))?;
    }
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: BOOL(0),
    };
    let mut opts = tokio::net::windows::named_pipe::ServerOptions::new();
    opts.first_pipe_instance(first_instance);
    let res = unsafe { opts.create_with_security_attributes_raw(name, (&raw mut sa).cast()) };
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
    res
}

/// Whether a program runs (by its executable's name, any case): the Mail pill asks for
/// OUTLOOK.EXE before it starts PowerShell, so a closed Outlook costs nothing.
pub fn process_running(exe: &str) -> bool {
    process_table().values().any(|p| p.exe.eq_ignore_ascii_case(exe))
}

/// Every process, by ID: its parent and its executable's name.
fn process_table() -> HashMap<u32, Proc> {
    let mut out = HashMap::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
            out.insert(
                entry.th32ProcessID,
                Proc {
                    parent: entry.th32ParentProcessID,
                    exe: String::from_utf16_lossy(&entry.szExeFile[..len]),
                },
            );
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    out
}

/// The ancestors of a process, nearest first, below the desktop shell.
pub fn process_ancestors(pid: u32) -> Vec<u32> {
    session_window::ancestors(&process_table(), pid)
}

/// Visible top-level windows that are nobody's dialog and have a title:
/// (handle, process ID, title).
fn top_windows() -> Vec<(isize, u32, String)> {
    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = unsafe { &mut *(lparam.0 as *mut Vec<(isize, u32, String)>) };
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() || GetWindow(hwnd, GW_OWNER).is_ok() {
                return true.into();
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
            let mut text = [0u16; 512];
            let len = GetWindowTextW(hwnd, &mut text);
            if len > 0 {
                list.push((hwnd.0 as isize, pid, String::from_utf16_lossy(&text[..len as usize])));
            }
        }
        true.into()
    }
    let mut list: Vec<(isize, u32, String)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut list as *mut _ as isize));
    }
    list
}

/// The first of `pids` that owns a window.
pub fn first_with_window(pids: &[u32]) -> Option<u32> {
    let windows = top_windows();
    pids.iter().copied().find(|pid| windows.iter().any(|(_, owner, _)| owner == pid))
}

/// The relay's ancestors and the session's window among them, from one snapshot.
pub fn relay_window_context(client: Option<u32>, warp_hint: bool) -> (Vec<u32>, Vec<u32>, bool) {
    let procs = process_table();
    let ancestors = client.map(|pid| session_window::ancestors(&procs, pid)).unwrap_or_default();
    let (owners, warp) = session_window_context(&procs, &ancestors, warp_hint);
    (ancestors, owners, warp)
}

/// Keep Warp's owner even if its window was temporarily hidden when the hook ran.
fn session_window_context(procs: &HashMap<u32, Proc>, ancestors: &[u32], warp_hint: bool) -> (Vec<u32>, bool) {
    let warp = ancestors.iter().copied().find(|pid| {
        procs.get(pid).is_some_and(|p| p.exe.eq_ignore_ascii_case("warp.exe"))
    });
    if warp_hint || warp.is_some() {
        return (warp.into_iter().collect(), true);
    }
    (first_with_window(ancestors).into_iter().collect(), false)
}

/// Validate the window captured by the authenticated relay. Nubo itself never
/// attaches to a console. HWND/PID pairs from payloads are checked against Win32
/// and the current user before they can become a session target.
pub fn session_console_window(payload: &serde_json::Value) -> Option<(isize, u32)> {
    let raw = isize::try_from(payload["nubo_console"]["hwnd"].as_i64()?).ok()?;
    let expected = u32::try_from(payload["nubo_console"]["pid"].as_u64()?).ok()?;
    let hwnd = HWND(raw as *mut _);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() { return None; }
        let mut actual = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut actual));
        if actual == 0 || actual != expected { return None; }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, actual).ok()?;
        let user = process_user_sid(process);
        let _ = CloseHandle(process);
        (user.is_some() && user == current_user_sid()).then_some((raw, actual))
    }
}

pub fn focus_session_console(session: &str) -> bool {
    let Some((raw, expected)) = session_window::window(session) else { return false };
    let hwnd = HWND(raw as *mut _);
    let mut actual = 0;
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() {
            return false;
        }
        GetWindowThreadProcessId(hwnd, Some(&mut actual));
    }
    actual == expected && bring_forward(raw)
}

/// Observe only; never raise a window to decide whether a completion is visible.
pub fn completion_in_foreground(session: &str, agent: &str) -> bool {
    // Fire-and-forget hooks can exit before their ancestry is sampled. Recover
    // the authenticated live session without focusing or selecting any window.
    if session_window::lookup(session).is_none() && session_window::window(session).is_none() {
        if let Some((owners, warp)) = recover_session_owners(session) {
            session_window::remember(session, owners, warp);
        }
    }
    unsafe {
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() { return false; }
        let mut pid = 0;
        GetWindowThreadProcessId(foreground, Some(&mut pid));
        if let Some((hwnd, owner)) = session_window::window(session) {
            if foreground.0 as isize == hwnd && pid == owner { return true; }
        }
        // A captured terminal owner is usable only when it has exactly one
        // visible window. Multiple windows require the exact HWND above.
        if session_window::window(session).is_none() {
            if let Some(owners) = session_window::lookup(session) {
                if owners.contains(&pid) {
                    let windows: Vec<_> = top_windows().into_iter().map(|(hwnd,owner,_)|(hwnd,owner)).collect();
                    if session_window::foreground_owner_matches(None,&owners,&windows,(foreground.0 as isize,pid)) { return true; }
                }
            }
        }
        crate::log::line(format!("completion window: session={session} foreground_pid={pid} owners={:?} exact={}", session_window::lookup(session), session_window::window(session).is_some()));
        // Query just the foreground PID, rather than scanning all processes.
        let Ok(process)=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,false,pid) else {return false};
        let mut path=[0u16;32768];let mut size=path.len() as u32;
        let ok=QueryFullProcessImageNameW(process,PROCESS_NAME_WIN32,PWSTR(path.as_mut_ptr()),&mut size).is_ok();
        let _=CloseHandle(process);
        if !ok {return false;}
        let path=String::from_utf16_lossy(&path[..size as usize]);
        let exe=path.rsplit(['\\','/']).next().unwrap_or("");
        if session_window::agent_host_matches(agent, exe) {
            return true;
        }
        session_window::window(session).is_none() && exe.eq_ignore_ascii_case("warp.exe") && {
            let windows = top_windows().into_iter().filter(|(_, owner, _)| *owner == pid).count();
            session_window::sole_warp_window_shows(session, exe, windows)
        }
    }
}

/// A resumed CLI may predate Nubo's hooks or have changed host since the cached
/// association. Recover its exact live process, not another session in the cwd.
fn recover_session_owners(session: &str) -> Option<(Vec<u32>, bool)> {
    if !session_window::valid_session(session) { return None; }
    let dir = super::home_dir().join(".claude").join("sessions");
    let Ok(entries) = std::fs::read_dir(dir) else { return None };
    let procs = process_table();
    for entry in entries.take(256).flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") { continue; }
        if !entry.metadata().is_ok_and(|meta| meta.is_file() && meta.len() <= 65536) { continue; }
        let Ok(raw) = std::fs::read_to_string(path) else { continue };
        let Some((pid, started)) = session_window::session_process(&raw, session) else { continue };
        if !procs.get(&pid).is_some_and(|proc| ["claude.exe", "node.exe"].contains(&proc.exe.to_ascii_lowercase().as_str()))
            || process_creation_time(pid) != Some(started) || !same_user_process(pid) { continue; }
        let ancestors = session_window::ancestors(&procs, pid);
        let (owners, warp) = session_window_context(&procs, &ancestors, false);
        if owners.is_empty() { continue; }
        return Some((owners, warp));
    }
    None
}

/// Whether the session's own Claude Code process still runs: its session file
/// names a claude.exe or node.exe of the user's, started when the file says.
pub fn session_process_alive(session: &str) -> bool {
    if !session_window::valid_session(session) { return false; }
    let dir = super::home_dir().join(".claude").join("sessions");
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    let procs = process_table();
    entries.take(256).flatten().any(|entry| {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") { return false; }
        if !entry.metadata().is_ok_and(|meta| meta.is_file() && meta.len() <= 65536) { return false; }
        let Ok(raw) = std::fs::read_to_string(path) else { return false };
        let Some((pid, started)) = session_window::session_process(&raw, session) else { return false };
        procs.get(&pid).is_some_and(|proc| ["claude.exe", "node.exe"].contains(&proc.exe.to_ascii_lowercase().as_str()))
            && process_creation_time(pid) == Some(started) && same_user_process(pid)
    })
}

pub fn recover_session_window(session: &str, folder: &str) -> bool {
    let Some((owners, warp)) = recover_session_owners(session) else { return false };
    let opened = if warp { focus_warp_window(&owners, folder, "", true) }
        else { focus_session_window(&owners, folder) };
    if opened { session_window::remember(session, owners, warp); }
    opened
}

/// A process's creation time, when it is alive and the user's: what tells the
/// same process from a newer one with its PID (session_window.rs keeps the
/// sessions' windows across restarts with it).
pub fn process_identity(pid: u32) -> Option<u64> {
    if !same_user_process(pid) { return None; }
    process_creation_time(pid)
}

/// The window still exists and still belongs to `pid`.
pub fn window_alive(hwnd: isize, pid: u32) -> bool {
    let hwnd = HWND(hwnd as *mut _);
    let mut actual = 0;
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() { return false; }
        GetWindowThreadProcessId(hwnd, Some(&mut actual));
    }
    actual == pid
}

/// The kind of terminal the first of `pids` still running is, for the log; "gone" when none is.
pub fn terminal_of(pids: &[u32]) -> &'static str {
    let procs = process_table();
    pids.iter().find_map(|pid| procs.get(pid)).map_or("gone", |proc| session_window::terminal_kind(&proc.exe))
}

fn same_user_process(pid: u32) -> bool {
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let sid = process_user_sid(process);
        let _ = CloseHandle(process);
        sid.is_some() && sid == current_user_sid()
    }
}

fn process_creation_time(pid: u32) -> Option<u64> {
    use ::windows::Win32::Foundation::FILETIME;
    use ::windows::Win32::System::Threading::GetProcessTimes;
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let result = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        result.ok()?;
        Some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }
}

/// Explicit recovery when a daemon has detached the original process tree.
/// The user selects a visible host; merely having Claude Desktop open is not
/// evidence that it owns a particular CLI session.
pub fn session_window_choices() -> Vec<session_window::WindowChoice> {
    let procs = process_table();
    top_windows().into_iter().filter_map(|(hwnd, pid, title)| {
        let host = session_window::host_name(&procs.get(&pid)?.exe)?;
        if !same_user_process(pid) { return None; }
        Some(session_window::WindowChoice { id: format!("{hwnd}:{pid}"),
            label: format!("{host} · {}", title.chars().take(96).collect::<String>()) })
    }).take(24).collect()
}

pub fn select_session_window(session: &str, id: &str) -> bool {
    if !session_window::valid_session(session) || !session_window_choices().iter().any(|choice| choice.id == id) { return false; }
    let Some((raw, owner)) = id.split_once(':') else { return false };
    let (Ok(hwnd), Ok(pid)) = (raw.parse::<isize>(), owner.parse::<u32>()) else { return false };
    // Recheck the pair after enumeration: the window may have closed meanwhile.
    let mut actual = 0;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut actual)); }
    if actual != pid { return false; }
    let warp = process_table().get(&pid).is_some_and(|proc| proc.exe.eq_ignore_ascii_case("warp.exe"));
    session_window::remember(session, vec![pid], warp);
    session_window::remember_window(session, (hwnd, pid));
    // The choice is kept even if Windows refuses the focus, but the caller only
    // marks the notice read when the window really came forward.
    bring_forward(hwnd)
}

/// When the short-lived relay exited before its ancestry could be read, use
/// the project title or the sole existing Warp window.
pub fn focus_warp_window(owners: &[u32], folder: &str, project: &str, allow_sole: bool) -> bool {
    let procs = process_table();
    let candidates: Vec<_> = top_windows().into_iter().filter(|(_, pid, _)| {
        procs.get(pid).is_some_and(|p| p.exe.eq_ignore_ascii_case("warp.exe"))
    }).collect();
    let owned: Vec<_> = candidates.iter().filter(|(_, pid, _)| owners.contains(pid)).collect();
    // A shared project title is not evidence that another Warp process owns
    // this session. Do not jump to an unrelated terminal after its host exits.
    let candidates = owned;
    let names = [folder, project].map(|name| name.trim().to_lowercase());
    let mut named = candidates.iter().copied().filter(|(_, _, title)| {
        let title = title.to_lowercase();
        names.iter().any(|name| name.len() >= 3 && name != "session" && title.contains(name))
    });
    let target = match (named.next(), named.next(), candidates.as_slice()) {
        (Some(window), None, _) => Some(window),
        (None, None, [window]) if allow_sole => Some(*window),
        _ => None,
    };
    target.is_some_and(|(hwnd, _, _)| bring_forward(*hwnd))
}

fn bring_forward(raw: isize) -> bool {
    let hwnd = HWND(raw as *mut _);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        // A program that stopped answering would hold every call below that
        // waits for it. The others are only queued, for one that stops later.
        if IsHungAppWindow(hwnd).as_bool() {
            crate::log::line("window: not brought forward, its program is not responding");
            return false;
        }
        let _ = ShowWindowAsync(hwnd, if IsIconic(hwnd).as_bool() { SW_RESTORE } else { SW_SHOW });

        // The island window has WS_EX_NOACTIVATE, so clicks on it do not make Nubo
        // the active foreground window. Windows blocks SetForegroundWindow unless the
        // calling thread is attached to the foreground thread or owns foreground rights.
        let fg_hwnd = GetForegroundWindow();
        if fg_hwnd == hwnd {
            return true;
        }

        let cur_thread = GetCurrentThreadId();
        let fg_thread = if fg_hwnd.0.is_null() {
            0
        } else {
            GetWindowThreadProcessId(fg_hwnd, None)
        };
        let target_thread = GetWindowThreadProcessId(hwnd, None);

        let attached_fg = if fg_thread != 0 && fg_thread != cur_thread {
            AttachThreadInput(cur_thread, fg_thread, true).as_bool()
        } else {
            false
        };

        let attached_target = if target_thread != 0 && target_thread != cur_thread && target_thread != fg_thread {
            AttachThreadInput(cur_thread, target_thread, true).as_bool()
        } else {
            false
        };

        let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS);
        let ok = SetForegroundWindow(hwnd).as_bool();

        if attached_target {
            let _ = AttachThreadInput(cur_thread, target_thread, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_thread, fg_thread, false);
        }

        ok || GetForegroundWindow() == hwnd
    }
}

/// Brings `pid`'s window forward — the one titled after `folder` if there are several.
pub fn focus_process_window(pid: u32, folder: &str) -> bool {
    let candidates: Vec<(isize, String)> = top_windows()
        .into_iter()
        .filter(|(_, owner, _)| *owner == pid)
        .map(|(hwnd, _, title)| (hwnd, title))
        .collect();
    session_window::pick_window(&candidates, folder).is_some_and(|hwnd| bring_forward(*hwnd))
}

/// Brings forward the window a session remembered (`window_owners`).
pub fn focus_session_window(owners: &[u32], folder: &str) -> bool {
    owners.iter().any(|pid| focus_process_window(*pid, folder))
}

/// Brings forward the window of a running app, by executable name.
fn focus_app(exe: &str) -> bool {
    let pids: Vec<u32> = process_table()
        .into_iter()
        .filter(|(_, p)| p.exe.eq_ignore_ascii_case(exe))
        .map(|(pid, _)| pid)
        .collect();
    top_windows()
        .into_iter()
        .find(|(_, owner, _)| pids.contains(owner))
        .is_some_and(|(hwnd, _, _)| bring_forward(hwnd))
}

pub fn focus_antigravity() -> bool {
    focus_app("antigravity.exe")
}

/// The Claude desktop app: brought forward when it runs (Claude Code's own
/// `claude.exe` has no window of its own, so it is never the one picked),
/// started from the Squirrel path or its registered MSIX protocol otherwise.
pub fn open_claude_desktop() -> bool {
    open_claude_with(
        || focus_app("claude.exe"),
        || {
            std::env::var_os("LOCALAPPDATA").is_some_and(|base| {
                let exe = PathBuf::from(base).join("AnthropicClaude").join("claude.exe");
                exe.is_file() && Command::new(exe).spawn().is_ok()
            })
        },
        || activate_protocol("claude://"),
    )
}

fn open_claude_with(
    focus: impl FnOnce() -> bool,
    squirrel: impl FnOnce() -> bool,
    protocol: impl FnOnce() -> bool,
) -> bool {
    focus() || squirrel() || protocol()
}

/// Let Windows resolve the app that registered this desktop protocol.
pub fn activate_protocol(uri: &str) -> bool {
    let uri = HSTRING::from(uri);
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        // A Tauri thread may already use MTA. Keep that apartment: the Shell can
        // delegate activation, and we must not uninitialize someone else's COM.
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return false;
        }
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC,
            lpVerb: w!("open"),
            lpFile: PCWSTR(uri.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        let opened = ShellExecuteExW(&mut info).is_ok();
        if initialized.is_ok() {
            CoUninitialize();
        }
        opened
    }
}

// ── New Claude Code session (launch.rs) ───────────────────────────────────────

/// Windows Terminal's `wt.exe`, when it is installed: on %PATH%, or as the
/// app execution alias the Store package puts in WindowsApps (a reparse point,
/// so it is looked at without being followed).
pub fn windows_terminal() -> Option<PathBuf> {
    find_on_path("wt").or_else(|| {
        let alias = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
            .join("Microsoft")
            .join("WindowsApps")
            .join("wt.exe");
        std::fs::symlink_metadata(&alias).is_ok().then_some(alias)
    })
}

/// "Choose a folder…": the system's folder picker (IFileOpenDialog with
/// FOS_PICKFOLDERS), over the island, `start` open in it. Runs on a thread of
/// its own, in a single-threaded apartment as the Shell's dialogs want.
pub fn pick_folder(app: &AppHandle, start: Option<&str>, title: &str) -> Option<String> {
    use ::windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use ::windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_FORCEFILESYSTEM,
        FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    let owner = app
        .get_webview_window(crate::island::WINDOW_LABEL)
        .and_then(|w| hwnd_of(&w))
        .map(|h| h.0 as isize);
    let start = start.map(HSTRING::from);
    let title = HSTRING::from(title);
    std::thread::spawn(move || unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return None;
        }
        let picked = (|| -> Option<String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            let options = dialog.GetOptions().ok()?;
            dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM).ok()?;
            let _ = dialog.SetTitle(&title);
            if let Some(start) = &start {
                if let Ok(folder) = SHCreateItemFromParsingName::<_, _, IShellItem>(start, None) {
                    let _ = dialog.SetFolder(&folder);
                }
            }
            // Cancelled: an error, and nothing picked.
            dialog.Show(owner.map(|raw| HWND(raw as *mut _))).ok()?;
            let item = dialog.GetResult().ok()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let path = name.to_string().ok();
            CoTaskMemFree(Some(name.0 as *const _));
            path
        })();
        if initialized.is_ok() {
            CoUninitialize();
        }
        picked
    })
    .join()
    .ok()
    .flatten()
}

#[cfg(test)]
mod claude_launch_tests {
    use super::open_claude_with;
    use std::cell::RefCell;

    #[test]
    fn tries_launchers_in_order_and_stops_after_success() {
        for (focus, squirrel, protocol, expected, calls) in [
            (true, true, true, true, vec!["focus"]),
            (false, true, true, true, vec!["focus", "squirrel"]),
            (false, false, true, true, vec!["focus", "squirrel", "protocol"]),
            (false, false, false, false, vec!["focus", "squirrel", "protocol"]),
        ] {
            let seen = RefCell::new(Vec::new());
            let result = open_claude_with(
                || {
                    seen.borrow_mut().push("focus");
                    focus
                },
                || {
                    seen.borrow_mut().push("squirrel");
                    squirrel
                },
                || {
                    seen.borrow_mut().push("protocol");
                    protocol
                },
            );
            assert_eq!(result, expected);
            assert_eq!(seen.into_inner(), calls);
        }
    }
}

// ── Global shortcuts ──────────────────────────────────────────────────────────

/// RegisterHotKey works in every Windows session.
pub fn global_shortcuts_blocked() -> Option<&'static str> {
    None
}

/// The character Ctrl+Alt(+Shift)+`vk` types on one of the installed keyboard
/// layouts, if any. Windows reads Ctrl+Alt as AltGr, so registering such a
/// combination as a global shortcut would stop the user typing that character
/// (AltGr+E is € on most European layouts, AltGr+A is ą in Polish).
pub fn ctrl_alt_types(vk: u16, shift: bool) -> Option<String> {
    let mut layouts = [HKL::default(); 32];
    let count = unsafe { GetKeyboardLayoutList(Some(&mut layouts[..])) };
    let count = usize::try_from(count).unwrap_or(0).min(layouts.len());

    let mut state = [0u8; 256];
    state[VK_CONTROL.0 as usize] = 0x80;
    state[VK_MENU.0 as usize] = 0x80;
    if shift {
        state[VK_SHIFT.0 as usize] = 0x80;
    }
    for &layout in &layouts[..count] {
        let scan = unsafe { MapVirtualKeyExW(u32::from(vk), MAPVK_VK_TO_VSC, Some(layout)) };
        let mut buf = [0u16; 8];
        // Flag 0x4: leave the keyboard state alone, so a dead key met here
        // doesn't change what the user types next (Windows 10 1607 and later).
        let n = unsafe { ToUnicodeEx(u32::from(vk), scan, &state, &mut buf, 0x4, Some(layout)) };
        let typed = match n {
            // A dead key (´ ^ ¨…) is still something the user types with it.
            n if n < 0 => String::from_utf16_lossy(&buf[..1]),
            0 => continue,
            n => String::from_utf16_lossy(&buf[..(n as usize).min(buf.len())]),
        };
        if typed.chars().any(|c| !c.is_control()) {
            return Some(typed);
        }
    }
    None
}

// ── Desktop Nubo window ──────────────────────────────────────────────────────

/// Windows places a window wherever it is asked, and the cursor poll is there.
pub fn desktop_mode() -> super::DesktopMode {
    super::DesktopMode::Poll
}

/// Same window styles as the island: never takes focus, never in Alt-Tab (it
/// is created without a taskbar button).
pub fn prepare_desktop_window(win: &WebviewWindow, _mode: super::DesktopMode) -> bool {
    make_non_activating(win);
    true
}

/// The cursor poll toggles WS_EX_TRANSPARENT from the body hit test instead.
pub fn set_desktop_shape(_win: &WebviewWindow, _shape: super::MouseShape) {}

/// Layer-shell only (Linux).
pub fn set_layer_margins(_win: &WebviewWindow, _x: f64, _y: f64) {}

/// Layer-shell only (Linux).
pub fn set_layer_overlay(_win: &WebviewWindow, _on: bool) {}

/// Layer-shell only (Linux): the logical size of the display the island is on.
pub fn layer_display(_island: &WebviewWindow, _nubo: &WebviewWindow) -> Option<(f64, f64)> {
    None
}

// ── Flow dictation's pill ─────────────────────────────────────────────────────
// On Windows the pill is placed with set_position and a cursor poll decides
// click-through (flow/pill.rs), like the island.

pub fn prepare_pill_window(win: &WebviewWindow, _mode: super::DesktopMode) -> bool {
    make_non_activating(win);
    let _ = win.set_ignore_cursor_events(true);
    true
}

pub fn set_pill_edge(_win: &WebviewWindow, _edge: &str) {}

pub fn set_pill_input(_win: &WebviewWindow, _rects: Vec<(f64, f64, f64, f64)>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_private_dir_applies_protected_owner_dacl() {
        use ::windows::Win32::Security::Authorization::GetNamedSecurityInfoW;
        use ::windows::Win32::Security::{GetSecurityDescriptorControl, SE_DACL_PROTECTED};

        let dir = std::env::temp_dir().join(format!("nubo-acl-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        ensure_private_dir(&dir).unwrap();

        let path_wide = HSTRING::from(dir.as_os_str());
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let err = unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut sd,
            )
        };
        assert_eq!(err.0, 0);
        let mut ctrl = 0u16;
        let mut rev = 0u32;
        unsafe {
            GetSecurityDescriptorControl(sd, &mut ctrl, &mut rev).unwrap();
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
        assert_ne!(ctrl & SE_DACL_PROTECTED.0, 0, "DACL inheritance should be disabled");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn private_pipe_authenticates_same_user_client() {
        use std::os::windows::io::AsRawHandle;

        let name = format!(r"\\.\pipe\nubo-sec-test-{}", std::process::id());
        let server = create_private_pipe(&name, true).unwrap();
        let client = std::fs::OpenOptions::new().read(true).write(true).open(&name).unwrap();
        assert!(pipe_client_is_same_user(server.as_raw_handle()));
        drop(client);
        drop(server);
    }
}

// A cached TOPMOST style does not guarantee the actual stacking order.
pub fn repair_island_order(win: &WebviewWindow) {
    use ::windows::Win32::Foundation::RECT;
    use ::windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use ::windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use ::windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, SetWindowPos, GW_HWNDPREV, HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    };
    fn visible_rect(h: HWND) -> Option<RECT> {
        let mut rect = RECT::default();
        let mut cloaked = 0u32;
        unsafe {
            if !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() {
                return None;
            }
            GetWindowRect(h, &mut rect).ok()?;
            DwmGetWindowAttribute(h, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4).ok()?;
        }
        (cloaked == 0).then_some(rect)
    }
    let Some(hwnd) = hwnd_of(win) else { return };
    let Some(island) = visible_rect(hwnd) else {
        return;
    };
    if island.bottom - island.top <= 5 || island.right - island.left <= 5 {
        return;
    }
    unsafe {
        // Never raise over a foreground fullscreen app, even if another
        // normal window is also above the island.
        let foreground = GetForegroundWindow();
        if let Some(r) = visible_rect(foreground) {
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let screen = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if GetMonitorInfoW(screen, &mut info).as_bool() {
                let m = info.rcMonitor;
                if r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
                {
                    return;
                }
            }
        }
        let mut above = hwnd;
        for _ in 0..48 {
            let Ok(next) = GetWindow(above, GW_HWNDPREV) else {
                break;
            };
            above = next;
            let style = GetWindowLongPtrW(above, GWL_EXSTYLE) as u32;
            if style & (WS_EX_TOPMOST | WS_EX_TRANSPARENT).0 != 0 {
                continue;
            }
            let mut pid = 0;
            GetWindowThreadProcessId(above, Some(&mut pid));
            if pid == std::process::id() {
                continue;
            }
            let Some(r) = visible_rect(above) else {
                continue;
            };
            let mut monitor = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let screen = MonitorFromWindow(above, MONITOR_DEFAULTTONEAREST);
            if !GetMonitorInfoW(screen, &mut monitor).as_bool() {
                continue;
            }
            let m = monitor.rcMonitor;
            if !covers_island(&island, &r, &m) {
                continue;
            }
            if SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            )
            .is_ok()
            {
                crate::log::event("island", crate::log::Level::Ok, "stacking_repair", &[]);
            }
            break;
        }
    }
}

fn covers_island(
    i: &::windows::Win32::Foundation::RECT,
    r: &::windows::Win32::Foundation::RECT,
    m: &::windows::Win32::Foundation::RECT,
) -> bool {
    let x = i.left + (i.right - i.left) / 2;
    let y = i.top + (i.bottom - i.top) / 2;
    (r.left..r.right).contains(&x)
        && (r.top..r.bottom).contains(&y)
        && !(r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom)
}

#[test]
fn island_order_ignores_fullscreen_and_other_monitor() {
    use ::windows::Win32::Foundation::RECT;
    let rect = |left, top, right, bottom| RECT {
        left,
        top,
        right,
        bottom,
    };
    let island = rect(3160, 184, 3880, 504);
    let monitor = rect(2560, 184, 4480, 1264);
    assert!(covers_island(
        &island,
        &rect(2552, 176, 4488, 1224),
        &monitor
    ));
    assert!(!covers_island(&island, &monitor, &monitor));
    assert!(!covers_island(&island, &rect(0, 0, 2560, 1440), &monitor));
}
