// "Open terminal" brings the window a Claude Code session runs in to the front,
// instead of opening its folder in VS Code (Mac 0.1.0: jump to the terminal).
//
// The relay is a grandchild of Claude Code, which runs in a shell, which runs
// in the terminal or editor whose window we want. When the relay connects, its
// process is still alive, so walking up from it finds that window's process.
// What is found is kept per session ID, here in memory only, and looked up when
// the button is clicked. A classic console can belong to conhost outside that
// ancestry; its actual window is captured separately. Failure never launches
// an unrelated editor.
//
// On Linux the same walk reads /proc. Which ancestor owns the window is only
// asked when the button is clicked (the display server answers then, not from
// the relay's thread), so every ancestor is kept, nearest first; on Windows
// only the one that owns a window.
//
// The OS calls live in platform/; this file is the logic, tested on fixtures.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// One process as a snapshot lists it.
#[derive(Debug, Clone)]
pub struct Proc {
    pub parent: u32,
    /// The executable's file name, as the snapshot gives it (`Code.exe`); on
    /// Linux the process name from /proc (`gnome-terminal-`, at most 15 bytes).
    pub exe: String,
}

/// One catalog shared with the frontend coverage test. Empty entries are CLI
/// agents: their actual terminal is identified by the authenticated hook.
pub fn agent_host_matches(agent: &str, exe: &str) -> bool {
    let Ok(hosts) = serde_json::from_str::<HashMap<String, Vec<String>>>(include_str!("../../src/core/agent-hosts.json")) else { return false };
    hosts.get(agent).is_some_and(|names| names.iter().any(|name| name.eq_ignore_ascii_case(exe)))
}

pub fn foreground_owner_matches(exact: Option<(isize,u32)>, owners: &[u32], windows: &[(isize,u32)], foreground: (isize,u32)) -> bool {
    if let Some(exact)=exact {return exact==foreground;}
    owners.contains(&foreground.1) && windows.iter().filter(|(_,pid)| *pid==foreground.1).count()==1
        && windows.contains(&foreground)
}

#[cfg(test)]
mod foreground_tests {
    use super::*;
    #[test]
    fn every_cli_uses_the_recorded_terminal_without_guessing_another_window() {
        for _agent in ["claude","cursor","antigravity","codex","gemini","copilot","muse","opencode","amp","hermes","claude-desktop"] {
            assert!(foreground_owner_matches(None,&[12],&[(100,12)],(100,12)));
            assert!(!foreground_owner_matches(None,&[12],&[(100,12),(101,12)],(101,12)));
            assert!(!foreground_owner_matches(Some((100,12)),&[12],&[(101,12)],(101,12)));
            assert!(!foreground_owner_matches(Some((100,12)),&[12],&[(100,13)],(100,13)));
            assert!(!foreground_owner_matches(None,&[],&[(100,12)],(100,12)));
        }
    }
    #[test]
    fn desktop_hosts_and_cli_sessions_are_distinct() {
        assert!(agent_host_matches("claude-desktop", "Claude.EXE"));
        assert!(agent_host_matches("cursor", "Cursor.exe"));
        assert!(agent_host_matches("codex", "ChatGPT.exe"));
        assert!(agent_host_matches("antigravity", "Antigravity.exe"));
        for agent in ["claude", "gemini", "copilot", "muse", "opencode", "amp", "hermes"] {
            assert!(!agent_host_matches(agent,"WindowsTerminal.exe"));
            assert!(!agent_host_matches(agent,"claude.exe"));
        }
        assert!(!agent_host_matches("unknown", "claude.exe"));
        assert!(!agent_host_matches("claude-desktop", "not-claude.exe"));
    }
}

/// Never the window of a session: the desktop shell and the services that sit
/// at the top of every process tree. Reaching one of them means the terminal
/// window was not an ancestor (a classic console window belongs to conhost).
#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_TREE_TOPS: &[&str] = &[
    "explorer.exe", "services.exe", "wininit.exe", "winlogon.exe", "svchost.exe",
    "smss.exe", "csrss.exe", "system", "sihost.exe", "userinit.exe",
];

/// The same on Linux, lower-cased and cut to the 15 bytes /proc keeps of a
/// name: init and the user's service manager, logins (local, display manager,
/// ssh), session managers, and the compositors, window managers and panels
/// that own windows of their own — reaching one means the session's terminal
/// was not an ancestor (tmux, screen, ssh), and raising the panel would be
/// wrong. PID 1 and processes of other users end the walk anyway
/// (platform/linux.rs leaves them out of the table).
#[cfg_attr(windows, allow(dead_code))]
const LINUX_TREE_TOPS: &[&str] = &[
    "systemd", "init", "sshd", "sshd-session", "login", "su", "sudo", "doas",
    "gdm-session-wor", "gdm-x-session", "gdm-wayland-ses", "sddm", "sddm-helper",
    "lightdm", "lxdm-session", "greetd", "xinit", "xorg", "xwayland",
    "dbus-daemon", "dbus-broker", "dbus-broker-lau",
    "gnome-session-b", "gnome-session", "gnome-shell",
    "startplasma-x11", "startplasma-way", "plasma_session", "ksmserver",
    "plasmashell", "kwin_x11", "kwin_wayland",
    "xfce4-session", "xfce4-panel", "xfdesktop", "xfwm4",
    "cinnamon-sessio", "cinnamon", "cinnamon-launch", "mate-session", "mate-panel",
    "marco", "lxsession", "lxqt-session", "lxqt-panel", "lxpanel", "openbox",
    "budgie-wm", "budgie-panel", "cosmic-session", "cosmic-comp", "cosmic-panel",
    "sway", "hyprland", "niri", "labwc", "wayfire", "river", "i3", "awesome",
    "bspwm", "waybar",
];

#[cfg(windows)]
const TREE_TOPS: &[&str] = WINDOWS_TREE_TOPS;
#[cfg(not(windows))]
const TREE_TOPS: &[&str] = LINUX_TREE_TOPS;

/// How far up we look. A session sits a handful of levels below its window.
pub const MAX_DEPTH: usize = 16;

/// The ancestors of `start`, nearest first, stopping before the top of the
/// tree. `start` itself — the relay — is not included. A loop in the parent
/// links (a parent ID reused by a newer process) ends the walk.
pub fn ancestors(procs: &HashMap<u32, Proc>, start: u32) -> Vec<u32> {
    ancestors_below(procs, start, TREE_TOPS)
}

fn ancestors_below(procs: &HashMap<u32, Proc>, start: u32, tops: &[&str]) -> Vec<u32> {
    let mut out = Vec::new();
    let mut seen = vec![start];
    let mut current = start;
    while out.len() < MAX_DEPTH {
        let Some(proc) = procs.get(&current) else { break };
        let parent = proc.parent;
        if parent == 0 || seen.contains(&parent) {
            break;
        }
        let Some(up) = procs.get(&parent) else { break };
        if tops.contains(&up.exe.to_ascii_lowercase().as_str()) {
            break;
        }
        out.push(parent);
        seen.push(parent);
        current = parent;
    }
    out
}

/// The nearest ancestor that owns a window: the terminal or the editor. The
/// Windows side walks `ancestors` itself (platform/windows.rs); this states the
/// rule the tests pin down.
#[cfg(test)]
pub fn window_owner(procs: &HashMap<u32, Proc>, start: u32, has_window: impl Fn(u32) -> bool) -> Option<u32> {
    ancestors_below(procs, start, WINDOWS_TREE_TOPS).into_iter().find(|pid| has_window(*pid))
}

/// `/proc/<pid>/stat` → (name, parent). The name sits between the first `(`
/// and the LAST `)`: it may itself hold spaces and parentheses (`tmux: server`,
/// `Web Content`, `a) b (c`), so splitting on spaces would misread the parent.
#[cfg_attr(windows, allow(dead_code))]
pub fn parse_stat(line: &str) -> Option<(String, u32)> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    if close < open {
        return None;
    }
    let name = &line[open + 1..close];
    let mut rest = line[close + 1..].split_ascii_whitespace();
    let _state = rest.next()?;
    let parent = rest.next()?.parse().ok()?;
    Some((name.to_string(), parent))
}

/// Of the windows on screen — (window, owner process, title) — the one to
/// bring forward: the windows of the nearest ancestor that has any, and among
/// them the one titled after the session's folder (see `pick_window`).
#[cfg_attr(windows, allow(dead_code))]
pub fn choose_window<'a, W>(ancestors: &[u32], windows: &'a [(W, u32, String)], folder: &str) -> Option<&'a W> {
    ancestors.iter().find_map(|pid| {
        let mine: Vec<(&'a W, String)> = windows
            .iter()
            .filter(|(_, owner, _)| owner == pid)
            .map(|(w, _, title)| (w, title.clone()))
            .collect();
        pick_window(&mine, folder).copied()
    })
}

/// Which of a process's windows to bring forward: the one whose title names
/// the session's folder (an editor with several projects open), else the first.
pub fn pick_window<'a, W>(windows: &'a [(W, String)], folder: &str) -> Option<&'a W> {
    let folder = folder.to_lowercase();
    let named = (!folder.is_empty())
        .then(|| windows.iter().find(|(_, title)| title.to_lowercase().contains(&folder)))
        .flatten();
    named.or_else(|| windows.first()).map(|(w, _)| w)
}

/// The last folder name of a path, either separator.
pub fn folder_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default()
}

/// Terminal/editor hosts for CLI recovery; desktop agents use their own opener. A project title is
/// never used to infer that a different process owns the session.
pub fn host_name(exe: &str) -> Option<&'static str> {
    match exe.to_ascii_lowercase().as_str() {
        "warp.exe" => Some("Warp"),
        "windowsterminal.exe" => Some("Windows Terminal"),
        "code.exe" => Some("Visual Studio Code"),
        "cursor.exe" => Some("Cursor"),
        "antigravity.exe" => Some("Antigravity"),
        "conhost.exe" | "openconsole.exe" | "cmd.exe" | "powershell.exe" | "pwsh.exe" => Some("Terminal"),
        _ => None,
    }
}

/// Read only the public session identity and PID, never the companion .key.
pub fn session_process(raw: &str, session: &str) -> Option<(u32, u64)> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    if value["sessionId"].as_str()? != session { return None; }
    let pid = u32::try_from(value["pid"].as_u64()?).ok().filter(|pid| *pid > 1)?;
    let started = value["procStart"].as_str()?.parse::<u64>().ok().filter(|time| *time > 0)?;
    Some((pid, started))
}

#[derive(serde::Serialize)]
pub struct WindowChoice {
    pub id: String,
    pub label: String,
}

// ── Sessions seen so far ──────────────────────────────────────────────────────

/// Session ID → the processes that may own its window, nearest first: the one
/// that does on Windows, every ancestor on Linux. Empty for a session whose
/// window could not be found, so it is not looked for on every event. Small:
/// an old session is dropped once there are more than this many.
pub(crate) const MAX_SESSIONS: usize = 64;

struct SessionWindow {
    id: String,
    owners: Vec<u32>,
    warp: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    window: Option<(isize, u32)>,
}

static SESSIONS: Mutex<Vec<SessionWindow>> = Mutex::new(Vec::new());

/// A session ID arrives in a hook payload: only what Claude Code sends (a
/// UUID) is kept, at most 128 characters.
pub(crate) fn valid_session(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn remember(session: &str, mut owners: Vec<u32>, warp: bool) {
    if !valid_session(session) {
        return;
    }
    owners.truncate(MAX_DEPTH);
    let mut list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    list.retain(|entry| entry.id != session);
    list.push(SessionWindow { id: session.to_owned(), owners, warp, window: None });
    let excess = list.len().saturating_sub(MAX_SESSIONS);
    list.drain(..excess);
}

/// Windows retries if an early hook failed to find a window — but not for a
/// session in Warp, whose shells run under a detached daemon: no owner is
/// found by looking again, and its window is found by Warp's own (focus_warp_window).
pub fn known(session: &str) -> bool {
    let list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    list.iter().any(|entry| entry.id == session && (!cfg!(windows) || !entry.owners.is_empty() || entry.warp))
}

/// Whether what was just found for the session (its owners, Warp, a console
/// window) is not what is kept for it already: only then is it worth a line in the log.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn differs(session: &str, owners: &[u32], warp: bool, console: bool) -> bool {
    let list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    list.iter().find(|entry| entry.id == session).is_none_or(|entry| {
        entry.owners.as_slice() != &owners[..owners.len().min(MAX_DEPTH)]
            || entry.warp != warp || entry.window.is_some() != console
    })
}

/// The processes that may own the session's window, nearest first, if any.
pub fn lookup(session: &str) -> Option<Vec<u32>> {
    let list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    list.iter().find(|entry| entry.id == session && !entry.owners.is_empty()).map(|entry| entry.owners.clone())
}

/// A console can belong to conhost or a broker, outside the relay's ancestry.
/// Keep its exact window as well as its process, bounded by the same session cache.
#[cfg(windows)]
pub fn remember_window(session: &str, window: (isize, u32)) {
    let mut list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = list.iter_mut().find(|entry| entry.id == session) {
        entry.window = Some(window);
    }
}

/// Warp runs its shells under a detached daemon, so a session in it may have no
/// owner. It is visible when Warp is in front with a single window — but only a
/// session known to run in Warp: any other one keeps its usual alert.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn sole_warp_window_shows(session: &str, foreground_exe: &str, windows_of_it: usize) -> bool {
    windows_of_it == 1 && foreground_exe.eq_ignore_ascii_case("warp.exe") && is_warp(session) && lookup(session).is_none()
}

// ── Looking for a window again ────────────────────────────────────────────────

/// Seconds before the window of a session is looked for again, after each miss.
const RETRY_AFTER: [u64; 4] = [1, 5, 30, 60];

struct Miss {
    id: String,
    count: usize,
    next: Instant,
}

static MISSES: Mutex<Vec<Miss>> = Mutex::new(Vec::new());

/// Whether it is time to look for the session's window (again). Looking takes
/// a snapshot of every process, too much for each event of a session whose
/// window cannot be found.
pub fn may_look(session: &str, now: Instant) -> bool {
    let misses = MISSES.lock().unwrap_or_else(|e| e.into_inner());
    misses.iter().find(|miss| miss.id == session).is_none_or(|miss| now >= miss.next)
}

/// Looked for, and either found or to be tried later.
pub fn looked(session: &str, found: bool, now: Instant) {
    let mut misses = MISSES.lock().unwrap_or_else(|e| e.into_inner());
    let count = misses.iter().position(|miss| miss.id == session).map_or(0, |at| misses.remove(at).count);
    if found || !valid_session(session) {
        return;
    }
    let next = now + Duration::from_secs(RETRY_AFTER[count.min(RETRY_AFTER.len() - 1)]);
    misses.push(Miss { id: session.to_owned(), count: count + 1, next });
    let excess = misses.len().saturating_sub(MAX_SESSIONS);
    misses.drain(..excess);
}

#[cfg(windows)]
pub fn window(session: &str) -> Option<(isize, u32)> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner()).iter()
        .find(|entry| entry.id == session).and_then(|entry| entry.window)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_warp(session: &str) -> bool {
    let list = SESSIONS.lock().unwrap_or_else(|e| e.into_inner());
    list.iter().any(|entry| entry.id == session && entry.warp)
}

// ── Kept across restarts ──────────────────────────────────────────────────────
//
// After Nubo restarts (or updates), the sessions it had found are still open in
// their terminals, but their events may not come again for a while: "Open
// terminal" had nothing to go on. The last MAX_SESSIONS entries are written to
// session-windows.json in Nubo's local folder, each process with its creation
// time, and read back at launch. An entry is used again only when each process
// is still the same one (same creation time, so a reused PID never matches),
// belongs to the user, and its window is still that process's. Nothing else
// is in the file: no folder, title or text of the session.

/// One session as the file keeps it.
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq)]
pub struct SavedWindow {
    pub id: String,
    /// (process, its creation time), nearest first.
    pub owners: Vec<(u32, u64)>,
    pub warp: bool,
    /// (window, its process, the process's creation time): a console's window.
    #[serde(default)]
    pub window: Option<(isize, u32, u64)>,
}

/// One entry of the list: (session, owners, Warp, console window).
type Entry = (String, Vec<u32>, bool, Option<(isize, u32)>);

/// What the list holds now, for telling whether the file is out of date.
pub(crate) fn fingerprint() -> Vec<Entry> {
    entries(&SESSIONS.lock().unwrap_or_else(|e| e.into_inner()))
}

fn entries(list: &[SessionWindow]) -> Vec<Entry> {
    list.iter().map(|entry| (entry.id.clone(), entry.owners.clone(), entry.warp, entry.window)).collect()
}

/// The list as the file keeps it. `identity` is a process's creation time when
/// it is alive and the user's; a process it does not know is left out, and so
/// is an entry left with nothing.
pub(crate) fn saved(list: Vec<Entry>, mut identity: impl FnMut(u32) -> Option<u64>) -> Vec<SavedWindow> {
    list.into_iter()
        .filter_map(|(id, owners, warp, window)| {
            let owners: Vec<(u32, u64)> = owners.into_iter().filter_map(|pid| Some((pid, identity(pid)?))).collect();
            let window = window.and_then(|(hwnd, pid)| Some((hwnd, pid, identity(pid)?)));
            (!owners.is_empty() || window.is_some()).then_some(SavedWindow { id, owners, warp, window })
        })
        .collect()
}

/// Puts back what the file kept, checked against the processes and windows
/// there are now. A session already seen since launch keeps what was seen.
/// Returns how many sessions came back.
pub(crate) fn restore(
    file: Vec<SavedWindow>,
    identity: impl Fn(u32) -> Option<u64>,
    window_alive: impl Fn(isize, u32) -> bool,
) -> usize {
    restore_into(&mut SESSIONS.lock().unwrap_or_else(|e| e.into_inner()), file, identity, window_alive)
}

fn restore_into(
    list: &mut Vec<SessionWindow>,
    file: Vec<SavedWindow>,
    identity: impl Fn(u32) -> Option<u64>,
    window_alive: impl Fn(isize, u32) -> bool,
) -> usize {
    let same = |pid: u32, created: u64| identity(pid) == Some(created);
    let mut back: Vec<SessionWindow> = Vec::new();
    for entry in file.into_iter().rev().take(MAX_SESSIONS) {
        if !valid_session(&entry.id) || back.iter().any(|b| b.id == entry.id) {
            continue;
        }
        let mut owners: Vec<u32> = entry.owners.iter().filter(|(pid, t)| same(*pid, *t)).map(|(pid, _)| *pid).collect();
        owners.truncate(MAX_DEPTH);
        let window = entry.window.filter(|(hwnd, pid, t)| same(*pid, *t) && window_alive(*hwnd, *pid)).map(|(hwnd, pid, _)| (hwnd, pid));
        if owners.is_empty() && window.is_none() {
            continue;
        }
        back.push(SessionWindow { id: entry.id, owners, warp: entry.warp, window });
    }
    back.reverse();
    back.retain(|b| !list.iter().any(|entry| entry.id == b.id));
    let count = back.len();
    // What came back is older than anything seen since launch.
    back.append(list);
    *list = back;
    let excess = list.len().saturating_sub(MAX_SESSIONS);
    list.drain(..excess);
    count
}

/// How often the file is brought up to date, when the list changed.
const SAVE_EVERY: Duration = Duration::from_secs(20);

/// Reads the file back, then keeps it up to date in the background.
pub fn keep_across_restarts(path: std::path::PathBuf) {
    std::thread::spawn(move || {
        let kept: Vec<SavedWindow> = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        if !kept.is_empty() {
            let back = restore(kept, crate::platform::process_identity, crate::platform::window_alive);
            crate::log::line(format!("session windows: {back} kept from before the restart"));
        }
        let mut last = fingerprint();
        // A process's creation time does not change: asked once per process.
        let mut known: std::collections::HashMap<u32, Option<u64>> = std::collections::HashMap::new();
        loop {
            std::thread::sleep(SAVE_EVERY);
            let now = fingerprint();
            if now == last {
                continue;
            }
            let pids: std::collections::HashSet<u32> =
                now.iter().flat_map(|(_, owners, _, window)| owners.iter().copied().chain(window.map(|(_, pid)| pid))).collect();
            known.retain(|pid, _| pids.contains(pid));
            let list = saved(now.clone(), |pid| *known.entry(pid).or_insert_with(|| crate::platform::process_identity(pid)));
            let written = serde_json::to_vec(&list).map_err(std::io::Error::other).and_then(|bytes| {
                let temp = path.with_extension("json.tmp");
                crate::config_file::write_like(&temp, &path, &bytes)?;
                std::fs::rename(&temp, &path)
            });
            match written {
                Ok(()) => last = now,
                Err(err) => crate::log::line(format!("session windows: not saved: {err}")),
            }
        }
    });
}

// ── Why a window was not found ────────────────────────────────────────────────

/// The reason "Open terminal" found no window, for the log: no session to
/// look up, nothing ever found for it, a Warp window not found, or a window
/// found once and gone since (closed, or its process ended).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn unavailable_reason(session: bool, owners: bool, console: bool, warp: bool) -> &'static str {
    if !session {
        "no_session"
    } else if warp {
        "warp_not_found"
    } else if owners || console {
        "window_gone"
    } else {
        "never_found"
    }
}

/// The kind of terminal a process is, for the log: one word, never a title.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn terminal_kind(exe: &str) -> &'static str {
    match host_name(exe) {
        Some("Warp") => "warp",
        Some("Windows Terminal") => "windows-terminal",
        Some("Visual Studio Code") => "vscode",
        Some("Cursor") => "cursor",
        Some("Antigravity") => "antigravity",
        Some("Terminal") => "console",
        _ => "other",
    }
}

#[cfg(test)]
pub fn forget(session: &str) {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner()).retain(|entry| entry.id != session);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_warp_session_is_visible_in_the_sole_warp_window() {
        remember("sole-warp", vec![], true);
        remember("sole-other", vec![], false);
        remember("sole-owned", vec![42], true);
        assert!(sole_warp_window_shows("sole-warp", "Warp.exe", 1));
        assert!(!sole_warp_window_shows("sole-warp", "warp.exe", 2));
        assert!(!sole_warp_window_shows("sole-warp", "code.exe", 1));
        for session in ["sole-other", "sole-owned", "sole-never-seen"] {
            assert!(!sole_warp_window_shows(session, "warp.exe", 1), "{session}");
        }
        for session in ["sole-warp", "sole-other", "sole-owned"] { forget(session); }
    }

    #[test]
    fn only_a_changed_window_is_worth_a_line() {
        let id = "differs-test";
        assert!(differs(id, &[], false, false), "a session never seen");
        remember(id, vec![42], false);
        assert!(!differs(id, &[42], false, false));
        assert!(differs(id, &[43], false, false), "other owners");
        assert!(differs(id, &[42], true, false), "now in Warp");
        assert!(differs(id, &[42], false, true), "a console window now");
        let deep: Vec<u32> = (1..=MAX_DEPTH as u32 + 3).collect();
        remember(id, deep.clone(), false);
        assert!(!differs(id, &deep, false, false), "compared as it is kept");
        remember(id, vec![], true);
        assert!(!differs(id, &[], true, false));
        forget(id);
    }

    #[test]
    fn a_window_not_found_is_looked_for_less_and_less_often() {
        let (id, start) = ("retry-window", Instant::now());
        let mut now = start;
        assert!(may_look(id, now));
        for wait in [1, 5, 30, 60, 60] {
            looked(id, false, now);
            assert!(!may_look(id, now + Duration::from_secs(wait) - Duration::from_millis(1)), "{wait}");
            now += Duration::from_secs(wait);
            assert!(may_look(id, now), "{wait}");
        }
        assert!(may_look("retry-another", start), "each session waits on its own");
        looked(id, true, now);
        assert!(may_look(id, now));
    }

    #[test]
    fn session_metadata_requires_exact_identity_pid_and_creation_time() {
        assert_eq!(session_process(r#"{"sessionId":"one","pid":42,"procStart":"123"}"#, "one"), Some((42, 123)));
        for raw in [r#"{"sessionId":"other","pid":42,"procStart":"123"}"#,
            r#"{"sessionId":"one","pid":0,"procStart":"123"}"#,
            r#"{"sessionId":"one","pid":-5,"procStart":"123"}"#,
            r#"{"sessionId":"one","pid":4294967296,"procStart":"123"}"#,
            r#"{"sessionId":"one","pid":42}"#, "broken"] {
            assert_eq!(session_process(raw, "one"), None);
        }
    }

    #[test]
    fn recovery_only_offers_agent_hosts_not_arbitrary_windows() {
        assert_eq!(host_name("Warp.exe"), Some("Warp"));
        assert_eq!(host_name("Claude.exe"), None);
        assert_eq!(host_name("WindowsTerminal.exe"), Some("Windows Terminal"));
        assert_eq!(host_name("conhost.exe"), Some("Terminal"));
        assert_eq!(host_name("explorer.exe"), None);
        assert_eq!(host_name("msedge.exe"), None);
        assert_eq!(host_name("notepad.exe"), None);
    }

    fn tree(entries: &[(u32, u32, &str)]) -> HashMap<u32, Proc> {
        entries
            .iter()
            .map(|(pid, parent, exe)| (*pid, Proc { parent: *parent, exe: exe.to_string() }))
            .collect()
    }

    #[test]
    fn windows_terminal_is_found_above_the_shells() {
        // WindowsTerminal → pwsh → claude (node) → bash → nubo-hook
        let procs = tree(&[
            (4, 0, "System"),
            (100, 4, "explorer.exe"),
            (200, 100, "WindowsTerminal.exe"),
            (300, 200, "pwsh.exe"),
            (400, 300, "node.exe"),
            (500, 400, "bash.exe"),
            (600, 500, "nubo-hook.exe"),
        ]);
        assert_eq!(ancestors_below(&procs, 600, WINDOWS_TREE_TOPS), [500, 400, 300, 200]);
        assert_eq!(window_owner(&procs, 600, |pid| pid == 200 || pid == 100), Some(200));
    }

    #[test]
    fn vs_code_is_found_through_its_pty_host() {
        let procs = tree(&[
            (100, 1, "explorer.exe"),
            (210, 100, "Code.exe"),
            (220, 210, "Code.exe"),
            (300, 220, "powershell.exe"),
            (400, 300, "node.exe"),
            (600, 400, "nubo-hook.exe"),
        ]);
        assert_eq!(window_owner(&procs, 600, |pid| pid == 210), Some(210));
    }

    #[test]
    fn a_classic_console_finds_nothing_rather_than_the_desktop() {
        // cmd.exe's window belongs to conhost, which is not an ancestor; the
        // walk must stop at explorer instead of picking the taskbar.
        let procs = tree(&[
            (100, 1, "explorer.exe"),
            (300, 100, "cmd.exe"),
            (400, 300, "node.exe"),
            (600, 400, "nubo-hook.exe"),
        ]);
        assert_eq!(window_owner(&procs, 600, |pid| pid == 100), None);
    }

    #[test]
    fn a_relay_already_gone_or_a_loop_ends_the_walk() {
        assert!(ancestors(&tree(&[]), 600).is_empty());
        let looped = tree(&[(1, 2, "a.exe"), (2, 1, "b.exe"), (3, 1, "nubo-hook.exe")]);
        assert_eq!(ancestors(&looped, 3), [1, 2]);
        let deep: Vec<(u32, u32, &str)> = (1..100).map(|i| (i, i + 1, "x.exe")).collect();
        assert_eq!(ancestors(&tree(&deep), 1).len(), MAX_DEPTH);
    }

    // ── Linux ──

    fn linux(entries: &[(u32, u32, &str)]) -> Vec<u32> {
        // platform/linux.rs leaves PID 1 out of the table; so do the fixtures.
        let start = entries.last().unwrap().0;
        ancestors_below(&tree(entries), start, LINUX_TREE_TOPS)
    }

    #[test]
    fn stat_lines_are_read_around_odd_process_names() {
        let line = "4242 (gnome-terminal-) S 1337 4242 4242 0 -1 4194560 2 0 0 0";
        assert_eq!(parse_stat(line), Some(("gnome-terminal-".to_string(), 1337)));
        // Spaces and parentheses in the name: only the last ')' ends it.
        let odd = "77 (a) b (c) S 12 77 77 34816 77";
        assert_eq!(parse_stat(odd), Some(("a) b (c".to_string(), 12)));
        assert_eq!(parse_stat("9 (tmux: server) S 1 9 9 0"), Some(("tmux: server".to_string(), 1)));
        assert_eq!(parse_stat("10 (Web Content) R 8 8 8"), Some(("Web Content".to_string(), 8)));
        assert_eq!(parse_stat("11 () S 2 0"), Some((String::new(), 2)));
        // Broken or cut short: nothing.
        assert_eq!(parse_stat(""), None);
        assert_eq!(parse_stat("12 (x S 3"), None);
        assert_eq!(parse_stat("13 )x( S 3"), None);
        assert_eq!(parse_stat("14 (x) S"), None);
        assert_eq!(parse_stat("15 (x) S -3"), None);
        assert_eq!(parse_stat("16 (x) S abc"), None);
    }

    #[test]
    fn linux_terminals_are_found_below_the_service_manager() {
        // systemd --user → gnome-terminal-server → bash → claude → sh → nubo-hook
        let gnome = [
            (900, 1, "systemd"),
            (1000, 900, "gnome-terminal-"),
            (1100, 1000, "bash"),
            (1200, 1100, "claude"),
            (1300, 1200, "sh"),
            (1400, 1300, "nubo-hook"),
        ];
        assert_eq!(linux(&gnome), [1300, 1200, 1100, 1000]);

        // A terminal started from the panel stops before the panel, which has
        // windows of its own.
        let panel = [
            (500, 400, "plasmashell"),
            (600, 500, "konsole"),
            (700, 600, "zsh"),
            (800, 700, "node"),
            (810, 800, "nubo-hook"),
        ];
        assert_eq!(linux(&panel), [800, 700, 600]);

        // VS Code: the pty host and the zygote lead up to the main process.
        let code = [
            (20, 1, "systemd"),
            (30, 20, "code"),
            (31, 30, "code"),
            (32, 31, "code"),
            (40, 32, "bash"),
            (41, 40, "node"),
            (42, 41, "nubo-hook"),
        ];
        assert_eq!(linux(&code), [41, 40, 32, 31, 30]);
    }

    #[test]
    fn linux_walks_end_at_logins_and_session_managers() {
        // Over ssh: nothing above the shell may be raised.
        let ssh = [(10, 1, "sshd"), (11, 10, "sshd-session"), (12, 11, "bash"), (13, 12, "claude"), (14, 13, "nubo-hook")];
        assert_eq!(linux(&ssh), [13, 12]);
        // tmux's server is daemonised under the service manager: no terminal.
        let tmux = [(5, 1, "systemd"), (6, 5, "tmux: server"), (7, 6, "bash"), (8, 7, "claude"), (9, 8, "nubo-hook")];
        assert_eq!(linux(&tmux), [8, 7, 6]);
        // An X session started by hand ends at xinit, names compared lower-cased.
        let xinit = [(2, 1, "xinit"), (3, 2, "Xorg"), (4, 2, "i3"), (50, 4, "xterm"), (51, 50, "bash"), (52, 51, "nubo-hook")];
        assert_eq!(linux(&xinit), [51, 50]);
    }

    #[test]
    fn linux_tree_tops_fit_in_a_process_name() {
        for top in LINUX_TREE_TOPS {
            assert!(top.len() <= 15, "{top} is longer than /proc keeps");
            assert_eq!(*top, top.to_ascii_lowercase());
        }
    }

    #[test]
    fn the_nearest_ancestor_with_a_window_is_chosen() {
        let windows = vec![
            ("panel", 500, "Panel".to_string()),
            ("notes", 30, "notes — Visual Studio Code".to_string()),
            ("nubo", 30, "lib.rs — nubo — Visual Studio Code".to_string()),
            ("other", 99, "nubo — elsewhere".to_string()),
        ];
        // The shell and node own nothing; VS Code's main process does.
        assert_eq!(choose_window(&[41, 40, 30, 500], &windows, "nubo"), Some(&"nubo"));
        assert_eq!(choose_window(&[41, 40, 30], &windows, "missing"), Some(&"notes"));
        // A nearer ancestor wins even when a farther one's title matches.
        assert_eq!(choose_window(&[500, 30], &windows, "nubo"), Some(&"panel"));
        // A title alone never picks a window of another process.
        assert_eq!(choose_window(&[41, 40], &windows, "nubo"), None);
        assert_eq!(choose_window::<&str>(&[1], &[], "x"), None);
    }

    #[test]
    fn the_window_named_after_the_project_wins() {
        let windows = vec![
            (1, "notes — Visual Studio Code".to_string()),
            (2, "app.ts — nubo — Visual Studio Code".to_string()),
        ];
        assert_eq!(pick_window(&windows, "Nubo"), Some(&2));
        assert_eq!(pick_window(&windows, "other"), Some(&1));
        assert_eq!(pick_window(&windows, ""), Some(&1));
        assert_eq!(pick_window::<i32>(&[], "x"), None);
        assert_eq!(folder_name(r"C:\Users\me\nubo\"), "nubo");
        assert_eq!(folder_name("/home/me/proj"), "proj");
    }

    #[test]
    fn sessions_are_remembered_by_id_and_only_plausible_ids_are_kept() {
        remember("s-test-1", vec![42], false);
        remember("s-test-1", vec![43, 44], false);
        assert_eq!(lookup("s-test-1"), Some(vec![43, 44]));
        #[cfg(windows)]
        {
            remember_window("s-test-1", (1234, 43));
            assert_eq!(window("s-test-1"), Some((1234, 43)));
            assert_eq!(window("different-session"), None);
            remember("s-test-1", vec![45], false);
            assert_eq!(window("s-test-1"), None, "replacement must not reuse the old HWND");
        }
        remember("not a session/../x", vec![7], false);
        assert!(!known("not a session/../x"));
        forget("s-test-1");
        assert!(!known("s-test-1"));

        // A session without a window is settled, with nothing to show.
        remember("s-test-2", Vec::new(), false);
        assert_eq!(known("s-test-2"), !cfg!(windows));
        assert_eq!(lookup("s-test-2"), None);
        remember("s-test-2", Vec::new(), true);
        assert!(is_warp("s-test-2"));
        assert!(known("s-test-2"), "a Warp session without owners is not looked for again");
        assert_eq!(lookup("s-test-2"), None);
        remember("s-test-2", vec![45], true);
        assert!(known("s-test-2"));
        assert_eq!(lookup("s-test-2"), Some(vec![45]));
        forget("s-test-2");
        assert!(!is_warp("s-test-2"));
        forget("s-test-2");

        // Only the latest sessions are kept. (One test: the list is shared.)
        for i in 0..(MAX_SESSIONS + 5) {
            remember(&format!("s-cap-{i}"), vec![1], false);
        }
        assert!(!known("s-cap-0"));
        assert!(known(&format!("s-cap-{}", MAX_SESSIONS + 4)));
        for i in 0..(MAX_SESSIONS + 5) {
            forget(&format!("s-cap-{i}"));
        }
    }

    #[test]
    fn what_was_found_comes_back_after_a_restart_only_while_it_is_the_same() {
        // Alive and the user's: 10 (created at 100), 20 (200), 30 (300). 40 is somebody else's.
        let identity = |pid: u32| match pid { 10 => Some(100), 20 => Some(200), 30 => Some(300), _ => None };
        let alive = |hwnd: isize, pid: u32| hwnd == 7 && pid == 30;
        let saved_entry = |id: &str, owners: Vec<(u32, u64)>, warp, window| SavedWindow { id: id.into(), owners, warp, window };
        let file = vec![
            saved_entry("r-same", vec![(10, 100), (20, 200)], false, None),
            // Its PID now belongs to a newer process: not the same one.
            saved_entry("r-reused", vec![(10, 99)], false, None),
            saved_entry("r-half", vec![(40, 1), (20, 200)], true, None),
            saved_entry("r-console", vec![], false, Some((7, 30, 300))),
            saved_entry("r-closed", vec![], false, Some((8, 30, 300))),
            saved_entry("bad id/..", vec![(10, 100)], false, None),
            saved_entry("r-seen", vec![(10, 100)], false, None),
        ];
        let mut list = vec![SessionWindow { id: "r-seen".into(), owners: vec![20], warp: false, window: None }];
        assert_eq!(restore_into(&mut list, file, identity, alive), 3);
        let now = entries(&list);
        let find = |id: &str| now.iter().find(|(e, ..)| e == id).cloned();
        assert_eq!(find("r-same").map(|e| e.1), Some(vec![10, 20]));
        assert_eq!(find("r-reused"), None);
        assert_eq!(find("r-half").map(|e| (e.1, e.2)), Some((vec![20], true)));
        assert_eq!(find("r-console").map(|e| e.3), Some(Some((7, 30))));
        assert_eq!(find("r-closed"), None);
        assert!(!now.iter().any(|(id, ..)| id.starts_with("bad")));
        assert_eq!(find("r-seen").map(|e| e.1), Some(vec![20]), "what was seen since launch wins");
        assert_eq!(now.last().map(|e| e.0.as_str()), Some("r-seen"), "and stays the newest");

        // Saved the way it is now; a process that ended is left out.
        let file = saved(now, |pid| if pid == 20 { None } else { identity(pid) });
        let same = file.iter().find(|s| s.id == "r-same").unwrap();
        assert_eq!(same.owners, vec![(10, 100)]);
        assert!(!file.iter().any(|s| s.id == "r-half" || s.id == "r-seen"), "nothing left to save for them");
        assert_eq!(file.iter().find(|s| s.id == "r-console").unwrap().window, Some((7, 30, 300)));
        let text = serde_json::to_string(&file).unwrap();
        assert_eq!(serde_json::from_str::<Vec<SavedWindow>>(&text).unwrap(), file);

        // Never more than the list keeps.
        let many: Vec<SavedWindow> = (0..MAX_SESSIONS + 10).map(|i| saved_entry(&format!("m-{i}"), vec![(10, 100)], false, None)).collect();
        let mut list = Vec::new();
        assert_eq!(restore_into(&mut list, many, identity, alive), MAX_SESSIONS);
        assert_eq!(list.last().map(|e| e.id.as_str()), Some(format!("m-{}", MAX_SESSIONS + 9).as_str()));
    }

    #[test]
    fn the_log_says_why_and_in_which_terminal() {
        assert_eq!(unavailable_reason(false, true, true, true), "no_session");
        assert_eq!(unavailable_reason(true, false, false, true), "warp_not_found");
        assert_eq!(unavailable_reason(true, true, false, false), "window_gone");
        assert_eq!(unavailable_reason(true, false, true, false), "window_gone");
        assert_eq!(unavailable_reason(true, false, false, false), "never_found");
        assert_eq!(terminal_kind("WindowsTerminal.exe"), "windows-terminal");
        assert_eq!(terminal_kind("Code.exe"), "vscode");
        assert_eq!(terminal_kind("OpenConsole.exe"), "console");
        assert_eq!(terminal_kind("warp.exe"), "warp");
        assert_eq!(terminal_kind("notepad.exe"), "other");
    }
}
