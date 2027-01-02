//! The little bit of Win32 the relay needs: who we are, and who is on the other
//! end of the pipe.
//!
//! Named pipes live in a machine-wide namespace, so `\\.\pipe\nubo-<name>` can
//! be created by *any* account that gets there first. Two defences, both cheap:
//! the pipe name carries our SID, and once connected we check the server process
//! really belongs to us, at an integrity level no lower than ours (peer.rs),
//! before sending anything.

use std::time::{Duration, Instant};

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, LocalFree, HLOCAL};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidSid, TokenIntegrityLevel, TokenUser,
    TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{SECURITY_ANONYMOUS, SECURITY_SQOS_PRESENT};
use windows::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};

use crate::peer::{server_trusted, Peer};
use crate::CONNECT_TIMEOUT;

/// Capture the console from the short-lived relay, never from Nubo's GUI
/// process. Detaching/closing a console therefore cannot terminate Nubo.
pub fn console_window() -> Option<(isize, u32)> {
    use windows::Win32::System::Console::{AttachConsole, FreeConsole, GetConsoleWindow, GetStdHandle, SetStdHandle,
        ATTACH_PARENT_PROCESS, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetWindowThreadProcessId, IsWindowVisible, GA_ROOTOWNER};
    unsafe {
        let attached = GetConsoleWindow().0.is_null();
        // Attach/FreeConsole can replace standard handles. Preserve the hook's
        // redirected pipes so permission decisions still reach Claude Code.
        let streams = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
            .map(|stream| (stream, GetStdHandle(stream).ok()));
        if attached && AttachConsole(ATTACH_PARENT_PROCESS).is_err() { return None; }
        let console = GetConsoleWindow();
        let owner = GetAncestor(console, GA_ROOTOWNER);
        let target = [owner, console].into_iter().find(|hwnd| {
            !hwnd.0.is_null() && IsWindowVisible(*hwnd).as_bool()
        }).and_then(|hwnd| {
            let mut pid = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            (pid != 0).then_some((hwnd.0 as isize, pid))
        });
        if attached {
            let _ = FreeConsole();
            for (stream, handle) in streams {
                if let Some(handle) = handle { let _ = SetStdHandle(stream, handle); }
            }
        }
        target
    }
}

/// `ERROR_PIPE_BUSY` — every instance is serving someone else right now. This is
/// the one error worth retrying: the server exists and a slot will free up.
const ERROR_PIPE_BUSY: i32 = 231;

/// `\\.\pipe\nubo-<sid>`. The SID keeps two accounts on the same machine from
/// ever meeting on the same pipe; the name falls back to the user name only if
/// the SID cannot be read at all, which should not happen.
fn pipe_path() -> String {
    let key = current_user_sid()
        .unwrap_or_else(|| std::env::var("USERNAME").unwrap_or_else(|_| "user".into()));
    format!(r"\\.\pipe\nubo-{key}")
}

/// Opens the pipe. Retries only while the server is busy: any other error means
/// there is nothing to talk to, and waiting would only delay Claude Code.
pub fn connect() -> Option<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    let path = pipe_path();
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    loop {
        match std::fs::OpenOptions::new().read(true).write(true)
            .security_qos_flags((SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS).0)
            .open(&path)
        {
            Ok(file) => {
                let handle = HANDLE(file.as_raw_handle());
                // Somebody else's server on our pipe name, or a lower-integrity one, gets nothing from us.
                return pipe_server_is_trusted(handle).then_some(file);
            }
            Err(err) => {
                if err.raw_os_error() != Some(ERROR_PIPE_BUSY) || Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
        }
    }
}

/// The SID of the account this process runs as, as `S-1-5-21-…`.
pub fn current_user_sid() -> Option<String> {
    unsafe { token_sid(GetCurrentProcess()) }
}

/// True when the process serving `handle` runs as the same user we do, at an
/// integrity level at least ours (peer.rs has the rule and its tests).
///
/// A failure to answer is treated as "not ours": refusing to talk to a pipe we
/// cannot vouch for costs one hook event, while trusting it could hand another
/// account, or a sandboxed program of ours, the contents of every tool call
/// and the answer to every permission prompt.
pub fn pipe_server_is_trusted(handle: HANDLE) -> bool {
    unsafe {
        let me = GetCurrentProcess();
        let (my_sid, my_level) = (token_sid(me), token_integrity(me));
        let mut pid = 0u32;
        if GetNamedPipeServerProcessId(handle, &mut pid).is_err() || pid == 0 {
            return false;
        }
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let (their_sid, their_level) = (token_sid(process), token_integrity(process));
        let _ = CloseHandle(process);
        server_trusted(
            &Peer { sid: my_sid.as_deref(), integrity: my_level },
            &Peer { sid: their_sid.as_deref(), integrity: their_level },
        )
    }
}

/// One `GetTokenInformation` class of a process's token, in a buffer of the
/// size it asks for. `process` is borrowed, never closed.
unsafe fn token_info(process: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Option<Vec<u8>> {
    let mut token = HANDLE::default();
    OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;

    // First call sizes the buffer, second fills it.
    let mut needed = 0u32;
    let _ = GetTokenInformation(token, class, None, 0, &mut needed);
    if needed == 0 {
        let _ = CloseHandle(token);
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = GetTokenInformation(
        token,
        class,
        Some(buf.as_mut_ptr().cast()),
        needed,
        &mut needed,
    )
    .is_ok();
    let _ = CloseHandle(token);
    ok.then_some(buf)
}

/// The integrity level of a process (`S-1-16-<level>`'s last part, see peer.rs).
/// `process` is borrowed, never closed.
unsafe fn token_integrity(process: HANDLE) -> Option<u32> {
    let buf = token_info(process, TokenIntegrityLevel)?;
    let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
    let sid = label.Label.Sid;
    if sid.0.is_null() || !IsValidSid(sid).as_bool() {
        return None;
    }
    let count = *GetSidSubAuthorityCount(sid);
    if count == 0 {
        return None;
    }
    Some(*GetSidSubAuthority(sid, u32::from(count) - 1))
}

/// The user SID behind a process handle. `process` is borrowed, never closed.
unsafe fn token_sid(process: HANDLE) -> Option<String> {
    let buf = token_info(process, TokenUser)?;
    let user = &*(buf.as_ptr() as *const TOKEN_USER);
    let mut text = PWSTR::null();
    ConvertSidToStringSidW(user.User.Sid, &mut text).ok()?;
    let sid = text.to_string().ok();
    let _ = LocalFree(Some(HLOCAL(text.0 as *mut _)));
    sid
}

/// The process that ran the relay (Claude Code, or the shell it used), held
/// open so its end can be seen even if Windows reuses its number.
pub struct Parent(HANDLE);

impl Parent {
    /// True once that process has exited.
    pub fn gone(&self) -> bool {
        use windows::Win32::Foundation::WAIT_OBJECT_0;
        use windows::Win32::System::Threading::WaitForSingleObject;
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_OBJECT_0 }
    }
}

impl Drop for Parent {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// Our parent process, from a process snapshot. None if it can't be opened
/// (then nothing is watched and the budget alone ends the wait).
pub fn parent() -> Option<Parent> {
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{GetCurrentProcessId, PROCESS_SYNCHRONIZE};
    unsafe {
        let me = GetCurrentProcessId();
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ppid = None;
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            if entry.th32ProcessID == me {
                ppid = Some(entry.th32ParentProcessID);
                break;
            }
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, false, ppid?).ok()?;
        Some(Parent(handle))
    }
}
