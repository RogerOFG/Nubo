// A new Claude Code session from the island, and a file dropped on a session —
// ports of LaunchScript.swift, SessionLauncher.swift and SessionDrop.swift.
//
// Launch: the user's terminal opens in the project with `claude` and the
// prompt. The prompt is never spliced into a command line:
// - Linux: it travels in NUBO_PROMPT, set on the terminal's process, and the
//   user's login shell runs `claude "$NUBO_PROMPT"` (as the Mac's script).
// - Windows: Windows Terminal starts its tabs with a fresh environment, not
//   wt.exe's (microsoft/terminal#11094), so an environment variable set on
//   wt.exe never reaches the tab. The prompt goes into a file of ours in the
//   temp folder instead; PowerShell reads it into $env:NUBO_PROMPT, deletes
//   it, and runs claude with that variable. Only the file's path, which we
//   made, is in the command line.
// The session then shows in the island like any other, through the hooks.
//
// Resume: a session whose terminal is gone opens again in a new terminal with
// `claude --resume <session>`. Only a session ID of Claude Code's own form (a
// UUID: hex digits and hyphens) goes in, so nothing in it can be read as an
// option or as shell syntax, and only an existing folder given by its full path.
//
// Drop: the session's window comes forward (the same lookup as "Open
// terminal", session_window.rs) and the paths are pasted with Flow's paste
// (flow/paste.rs), escaped as a drag onto that terminal would write them.
//
// The command lines are built by the pure functions below, tested here; the
// spawning and the OS calls are the few lines after them.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::{flow, herdr, platform, session_window};

/// What to start: a program, its arguments, extra environment, its folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spawn {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub dir: String,
}

/// The prompt as it is handed over: trimmed, on one line.
pub fn clean_prompt(prompt: &str) -> String {
    prompt.split(['\r', '\n']).map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// A folder a session may start in: an existing folder given by its full path.
pub fn valid_folder(folder: &str) -> bool {
    let p = Path::new(folder);
    !folder.is_empty() && p.is_absolute() && p.is_dir()
}

/// A session ID that may follow `--resume`: Claude Code's own form, a UUID
/// (8-4-4-4-12 hex digits). Nothing else: no option, no space, no quote.
pub fn valid_resume_id(id: &str) -> bool {
    let groups: Vec<&str> = id.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, len)| g.len() == len && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

// ── Linux ─────────────────────────────────────────────────────────────────────

/// The shell's single quotes, only where needed: 'it'\''s' for it's.
#[cfg_attr(windows, allow(dead_code))]
pub fn sh_quote(s: &str) -> String {
    let plain = !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+=:@,".contains(c));
    if plain {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', r"'\''"))
    }
}

/// What the terminal runs: the user's login shell (so `claude` is found as in
/// any terminal), Claude Code with the prompt from NUBO_PROMPT, then the
/// shell again in the project once Claude Code quits.
#[cfg_attr(windows, allow(dead_code))]
pub fn shell_command(shell: &str, has_prompt: bool) -> Vec<String> {
    let run = if has_prompt { r#"claude "$NUBO_PROMPT""# } else { "claude" };
    vec![shell.to_string(), "-lic".to_string(), format!("{run}; exec {} -l", sh_quote(shell))]
}

/// The same for a session resumed: `claude --resume <session>`, then the shell.
/// The ID is checked here too: it is spelled out in the command.
#[cfg_attr(windows, allow(dead_code))]
pub fn resume_shell_command(shell: &str, session: &str) -> Option<Vec<String>> {
    valid_resume_id(session)
        .then(|| vec![shell.to_string(), "-lic".to_string(), format!("claude --resume {session}; exec {} -l", sh_quote(shell))])
}

/// The terminals we know how to hand a command and a folder to, best first
/// after $TERMINAL: the desktop's own default (Debian's x-terminal-emulator),
/// then the usual ones.
#[cfg_attr(windows, allow(dead_code))]
pub const LINUX_TERMINALS: &[&str] = &[
    "x-terminal-emulator", "gnome-terminal", "ptyxis", "konsole", "kitty", "alacritty", "wezterm", "foot", "xterm",
];

/// The terminals to try, in order: $TERMINAL's program first, if set.
#[cfg_attr(windows, allow(dead_code))]
pub fn linux_candidates(env_terminal: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(first) = env_terminal.and_then(|t| t.split_whitespace().next()) {
        out.push(first.to_string());
    }
    for t in LINUX_TERMINALS {
        if !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

/// The arguments that make `terminal` open a window in `dir` running `command`.
/// Unknown terminals get the common `-e` (as x-terminal-emulator must take).
/// konsole and wezterm are asked for a process of their own, so the window
/// gets this environment (NUBO_PROMPT) and not the one of a running copy.
#[cfg_attr(windows, allow(dead_code))]
pub fn linux_terminal_args(terminal: &str, dir: &str, command: &[String]) -> Vec<String> {
    let name = Path::new(terminal).file_name().and_then(|n| n.to_str()).unwrap_or(terminal);
    let mut args: Vec<String> = match name {
        "gnome-terminal" => vec![format!("--working-directory={dir}"), "--".into()],
        "ptyxis" => vec!["--new-window".into(), "-d".into(), dir.into(), "--".into()],
        "konsole" => vec!["--separate".into(), "--workdir".into(), dir.into(), "-e".into()],
        "kitty" => vec!["--directory".into(), dir.into()],
        "alacritty" => vec!["--working-directory".into(), dir.into(), "-e".into()],
        "wezterm" => vec!["start".into(), "--always-new-process".into(), "--cwd".into(), dir.into(), "--".into()],
        "foot" => vec![format!("--working-directory={dir}")],
        _ => vec!["-e".into()],
    };
    args.extend(command.iter().cloned());
    args
}

/// The whole launch on Linux, `terminal` being the one found.
#[cfg_attr(windows, allow(dead_code))]
pub fn linux_spawn(terminal: &str, shell: &str, folder: &str, prompt: &str) -> Spawn {
    let prompt = clean_prompt(prompt);
    let command = shell_command(shell, !prompt.is_empty());
    let env = if prompt.is_empty() { Vec::new() } else { vec![("NUBO_PROMPT".to_string(), prompt)] };
    Spawn { program: terminal.to_string(), args: linux_terminal_args(terminal, folder, &command), env, dir: folder.to_string() }
}

/// The whole resume on Linux; None for an ID that is not a session's.
#[cfg_attr(windows, allow(dead_code))]
pub fn linux_resume_spawn(terminal: &str, shell: &str, folder: &str, session: &str) -> Option<Spawn> {
    let command = resume_shell_command(shell, session)?;
    Some(Spawn { program: terminal.to_string(), args: linux_terminal_args(terminal, folder, &command), env: Vec::new(), dir: folder.to_string() })
}

// ── Windows ───────────────────────────────────────────────────────────────────

/// PowerShell's single quotes: 'it''s' for it's.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn ps_quote(s: &str) -> String {
    const SMART_QUOTES: [char; 4] = ['\u{2018}', '\u{2019}', '\u{201a}', '\u{201b}'];
    let literal = |part: &str| format!("'{}'", part.replace('\'', "''"));
    if !s.contains(SMART_QUOTES) {
        return literal(s);
    }
    // PowerShell also treats these Unicode characters as single-quote delimiters.
    let mut expression = String::from("(");
    let mut start = 0;
    for (offset, ch) in s.match_indices(SMART_QUOTES) {
        expression.push_str(&literal(&s[start..offset]));
        expression.push_str(&format!(" + [char]{} + ", ch.chars().next().unwrap() as u32));
        start = offset + ch.len();
    }
    expression.push_str(&literal(&s[start..]));
    expression.push(')');
    expression
}

/// The prompt as it is written to the file on Windows. `claude` there is
/// often npm's claude.cmd, and cmd.exe reads its command line again: a double
/// quote in the prompt would end the quoted argument and let the rest run as
/// commands. It becomes a single quote, which reads the same to Claude.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_prompt(prompt: &str) -> String {
    clean_prompt(prompt).replace('"', "'")
}

/// cmd.exe looks for a program in the current folder before %PATH%, and that
/// folder is the project: a `claude.cmd` or `node.exe` in a cloned repository
/// would run instead of the installed one. This variable turns that off.
#[cfg_attr(not(windows), allow(dead_code))]
const NO_CURRENT_DIR: &str = "NoDefaultCurrentDirectoryInExePath";

/// What PowerShell runs. With a prompt: read the file into NUBO_PROMPT,
/// delete it, start Claude Code with it. `Get-Command -CommandType
/// Application` takes claude.exe or claude.cmd, never npm's claude.ps1, which
/// the default execution policy refuses to run. No double quote and nothing
/// but the file's path, which is ours, is spelled out.
///
/// PowerShell quotes an argument only when it holds a space, and cmd.exe reads
/// a .cmd's command line again: `https://x/?a=1&calc` would run `calc`. So a
/// .cmd is started by a cmd.exe line of our own, which names the prompt as a
/// quoted variable. cmd.exe expands it once, inside the quotes, so `&`, `|`,
/// `%` and `!` in it stay text. The quote and percent signs are built from
/// their codes: wt.exe would otherwise read them on the way. A trailing
/// backslash is doubled, or it would escape the closing quote.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn powershell_script(prompt_file: Option<&str>) -> String {
    let claude = "(Get-Command claude -CommandType Application -TotalCount 1)";
    match prompt_file {
        None => format!("$env:{NO_CURRENT_DIR} = '1'; & {claude}"),
        Some(file) => {
            let f = ps_quote(file);
            format!(
                "$env:{NO_CURRENT_DIR} = '1'; $env:NUBO_PROMPT = Get-Content -LiteralPath {f} -Raw -Encoding UTF8; \
                 Remove-Item -LiteralPath {f}; $env:NUBO_CLAUDE = {claude}.Source; \
                 if ($env:NUBO_CLAUDE -match '\\.(cmd|bat)$') {{ \
                 $env:NUBO_PROMPT = $env:NUBO_PROMPT -replace '(\\\\+)$', '$1$1'; \
                 $q = [string][char]34; $p = [string][char]37; \
                 & $env:ComSpec /d /v:off /s /c \
                 ($q + $q + $p + 'NUBO_CLAUDE' + $p + $q + ' ' + $q + $p + 'NUBO_PROMPT' + $p + $q + $q) \
                 }} else {{ & $env:NUBO_CLAUDE $env:NUBO_PROMPT }}"
            )
        }
    }
}

/// What PowerShell runs to resume a session: Claude Code with `--resume` and
/// the ID, which holds only hex digits and hyphens, so neither PowerShell nor
/// the cmd.exe of npm's claude.cmd reads anything in it. None for any other ID.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn powershell_resume_script(session: &str) -> Option<String> {
    valid_resume_id(session).then(|| {
        format!("$env:{NO_CURRENT_DIR} = '1'; & (Get-Command claude -CommandType Application -TotalCount 1) --resume '{session}'")
    })
}

/// wt.exe splits its command line into several commands at each `;`: in the
/// command it hands the shell, they are written `\;`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn wt_escape(s: &str) -> String {
    s.replace(';', r"\;")
}

/// The terminal a Windows launch uses, as Settings keeps it; what is not known is "" (automatic).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn terminal_choice(raw: &str) -> &'static str {
    match raw {
        "windows-terminal" => "windows-terminal",
        "powershell" => "powershell",
        "cmd" => "cmd",
        "warp" => "warp",
        _ => "",
    }
}

/// The batch file CMD runs (and Warp, through `cmd /C`). A prompt goes through
/// `powershell_script`: a batch file cannot hand npm's claude.cmd a text with
/// `&`, `!` or `%` in it unchanged, and `set /p` cuts it at 1,023 characters.
/// That script holds no double quote, so it stays one quoted argument; only a
/// `%` in our own file's path has to be doubled. `setlocal` ends with the file,
/// so the console left open behaves as usual.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn cmd_script(prompt_file: Option<&str>) -> String {
    cmd_script_for(&powershell_script(prompt_file))
}

/// The batch file for any of our PowerShell scripts (a launch or a resume).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn cmd_script_for(script: &str) -> String {
    format!(
        "@echo off\r\nsetlocal DisableDelayedExpansion\r\n\
         \"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoLogo -NoProfile -Command \"{}\"\r\n",
        script.replace('%', "%%")
    )
}

/// A console of its own running `batch` in `folder`, and staying open after it.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn cmd_spawn(batch: &str, folder: &str) -> Spawn {
    Spawn { program: "cmd.exe".into(), args: vec!["/K".into(), batch.into()], env: Vec::new(), dir: folder.to_string() }
}

/// YAML's single quotes: 'it''s' for it's.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn yaml_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Warp's launch configuration for one session: a tab in `folder` that runs
/// `batch` through `cmd /C`. Written over the same file at each launch.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn warp_config(folder: &str, batch: &str) -> String {
    format!(
        "# Written by Nubo for \"New Claude Code session\"; replaced at each launch.\n---\nname: nubo-session\n\
         windows:\n  - tabs:\n      - title: Claude Code\n        layout:\n          cwd: {}\n          commands:\n            - exec: {}\n",
        yaml_quote(folder),
        yaml_quote(&format!("cmd.exe /C \"{batch}\""))
    )
}

/// The whole launch on Windows: in Windows Terminal (`wt`, its path) when it
/// is installed, else PowerShell in a console of its own (the caller gives it
/// one). `shell` is pwsh.exe or powershell.exe.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_spawn(wt: Option<&str>, shell: &str, folder: &str, prompt_file: Option<&str>) -> Spawn {
    windows_spawn_for(wt, shell, folder, powershell_script(prompt_file))
}

/// The same for any of our PowerShell scripts (a launch or a resume).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_spawn_for(wt: Option<&str>, shell: &str, folder: &str, script: String) -> Spawn {
    // Windows Terminal parses semicolons in its own argument list. For paths
    // that contain one, start the shell directly with the same working directory.
    match wt.filter(|_| !folder.contains(';')) {
        Some(wt) => Spawn {
            program: wt.to_string(),
            args: vec![
                "-d".into(), folder.into(), shell.into(),
                "-NoExit".into(), "-NoLogo".into(), "-Command".into(), wt_escape(&script),
            ],
            env: Vec::new(),
            dir: folder.to_string(),
        },
        None => Spawn {
            program: shell.to_string(),
            args: vec!["-NoExit".into(), "-NoLogo".into(), "-Command".into(), script],
            env: Vec::new(),
            dir: folder.to_string(),
        },
    }
}

// ── Drop ──────────────────────────────────────────────────────────────────────

/// What a file dropped on a session types into its prompt: the paths as a
/// terminal writes them when files are dragged onto it, then a space. Claude
/// Code takes them as files, an image path as the image. Windows Terminal
/// puts a path with a space in double quotes (a backslash is a separator
/// there); a Linux terminal, like the Mac's, puts a backslash before spaces
/// and shell characters.
pub fn drop_text(paths: &[String], windows: bool) -> String {
    let escaped: Vec<String> = paths
        .iter()
        .map(|path| {
            if windows {
                if path.chars().any(|c| c == ' ' || "&()[]{}^=;!'+,`~".contains(c)) {
                    format!("\"{path}\"")
                } else {
                    path.clone()
                }
            } else {
                let special = " ()'\"\\&;|<>*?[]{}$`!#~";
                path.chars().map(|c| if special.contains(c) { format!("\\{c}") } else { c.to_string() }).collect()
            }
        })
        .collect();
    format!("{} ", escaped.join(" "))
}

// ── Commands ──────────────────────────────────────────────────────────────────

fn start(spawn: &Spawn, new_console: bool) -> std::io::Result<()> {
    let mut cmd = Command::new(&spawn.program);
    cmd.args(&spawn.args).current_dir(&spawn.dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // PowerShell on its own needs a console window to show in; wt.exe
        // opens its own window and must not flash one.
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        if new_console {
            cmd.creation_flags(CREATE_NEW_CONSOLE);
        } else {
            platform::no_console(&mut cmd);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = new_console;
        // Nubo's own GDK settings stay out of the terminal (platform/linux.rs).
        platform::no_console(&mut cmd);
    }
    for (k, v) in &spawn.env {
        cmd.env(k, v);
    }
    cmd.spawn().map(|_| ())
}

#[cfg(target_os = "linux")]
fn launch_here(folder: &str, prompt: &str) -> Result<String, String> {
    launch_linux(|terminal, shell| Some(linux_spawn(terminal, shell, folder, prompt)))
}

#[cfg(target_os = "linux")]
fn resume_here(folder: &str, session: &str) -> Result<String, String> {
    launch_linux(|terminal, shell| linux_resume_spawn(terminal, shell, folder, session))
}

/// The first terminal found that starts what `spawn` builds for it.
#[cfg(target_os = "linux")]
fn launch_linux(spawn: impl Fn(&str, &str) -> Option<Spawn>) -> Result<String, String> {
    let shell = std::env::var("SHELL").ok().filter(|s| Path::new(s).is_absolute()).unwrap_or_else(|| "/bin/bash".into());
    let env_terminal = std::env::var("TERMINAL").ok();
    for candidate in linux_candidates(env_terminal.as_deref()) {
        let Some(path) = (if Path::new(&candidate).is_absolute() {
            Some(std::path::PathBuf::from(&candidate)).filter(|p| p.is_file())
        } else {
            platform::find_on_path(&candidate)
        }) else {
            continue;
        };
        let spawn = spawn(&path.to_string_lossy(), &shell).ok_or("not a session")?;
        match start(&spawn, false) {
            Ok(()) => return Ok(candidate),
            Err(err) => crate::log::line(format!("launch: {candidate} didn't start: {err}")),
        }
    }
    Err("no terminal found".into())
}

#[cfg(windows)]
fn launch_here(folder: &str, prompt: &str) -> Result<String, String> {
    let prompt = windows_prompt(prompt);
    let file = if prompt.is_empty() {
        None
    } else {
        let mut bytes = [0u8; 8];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes).map_err(|_| "no randomness")?;
        let name = format!("nubo-prompt-{}.txt", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let path = std::env::temp_dir().join(name);
        std::fs::write(&path, prompt.as_bytes()).map_err(|e| e.to_string())?;
        // PowerShell deletes it once read; this catches a terminal that never started.
        let stale = path.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(120));
            let _ = std::fs::remove_file(stale);
        });
        Some(path.to_string_lossy().to_string())
    };
    launch_script(folder, &powershell_script(file.as_deref()))
}

#[cfg(windows)]
fn resume_here(folder: &str, session: &str) -> Result<String, String> {
    launch_script(folder, &powershell_resume_script(session).ok_or("not a session")?)
}

/// One of our PowerShell scripts in the terminal Settings asks for.
#[cfg(windows)]
fn launch_script(folder: &str, script: &str) -> Result<String, String> {
    let choice = terminal_choice(&crate::settings::load().launch_terminal);

    // CMD and Warp run a batch file of ours (it reads the prompt file).
    if choice == "cmd" || choice == "warp" {
        let mut bytes = [0u8; 8];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes).map_err(|_| "no randomness")?;
        let name = format!("nubo-session-{}.cmd", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let batch = std::env::temp_dir().join(name);
        std::fs::write(&batch, cmd_script_for(script)).map_err(|e| e.to_string())?;
        let stale = batch.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(120));
            let _ = std::fs::remove_file(stale);
        });
        let batch = batch.to_string_lossy().to_string();
        if choice == "cmd" {
            return start(&cmd_spawn(&batch, folder), true).map(|()| "CMD".into()).map_err(|e| e.to_string());
        }
        return launch_warp(folder, &batch);
    }

    // By name, found on %PATH% by the terminal: a full path would carry the
    // spaces of "Program Files" through wt.exe's re-joined command line.
    let shell = if platform::find_on_path("pwsh").is_some() { "pwsh.exe" } else { "powershell.exe" };
    if choice != "powershell" {
        if let Some(wt) = platform::windows_terminal() {
            let spawn = windows_spawn_for(Some(&wt.to_string_lossy()), shell, folder, script.to_string());
            let direct = spawn.program == shell;
            match start(&spawn, direct) {
                Ok(()) => return Ok(if direct { "PowerShell" } else { "Windows Terminal" }.into()),
                Err(err) => crate::log::line(format!("launch: Windows Terminal didn't start: {err}")),
            }
        }
    }
    let spawn = windows_spawn_for(None, shell, folder, script.to_string());
    start(&spawn, true).map(|()| "PowerShell".into()).map_err(|e| e.to_string())
}

/// Warp has no command line for "a tab here running this": a launch
/// configuration (YAML in Warp's own folder) says it, and Warp's `warp://launch/`
/// address opens it.
#[cfg(windows)]
fn launch_warp(folder: &str, batch: &str) -> Result<String, String> {
    let dir = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .ok_or("no APPDATA")?
        .join("warp")
        .join("Warp")
        .join("data")
        .join("launch_configurations");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("nubo-session.yaml"), warp_config(folder, batch)).map_err(|e| e.to_string())?;
    let mut cmd = Command::new("cmd.exe");
    cmd.args(["/C", "start", "", "warp://launch/nubo-session"]);
    platform::no_console(&mut cmd);
    cmd.spawn().map(|_| "Warp".to_string()).map_err(|e| e.to_string())
}

/// Opens the user's terminal in `folder` with Claude Code and the prompt.
/// False when the folder isn't one or no terminal could be started.
#[tauri::command]
pub fn launch_session(folder: String, prompt: String) -> bool {
    if !valid_folder(&folder) {
        return false;
    }
    let name = session_window::folder_name(&folder).to_string();
    match launch_here(&folder, &prompt) {
        Ok(terminal) => {
            crate::log::line(format!("launch: Claude Code in {name} with {terminal}"));
            true
        }
        Err(err) => {
            crate::log::line(format!("launch: couldn't open a terminal in {name}: {err}"));
            false
        }
    }
}

/// "Resume in a new terminal": a session whose terminal is gone opens again in
/// its project with `claude --resume <session>`. Only the island asks, only
/// for a session ID of Claude Code's form and an existing folder.
#[tauri::command]
pub fn resume_session(window: tauri::WebviewWindow, session_id: String, folder: String) -> bool {
    if window.label() != crate::island::WINDOW_LABEL || !valid_resume_id(&session_id) || !valid_folder(&folder) {
        crate::log::line("resume refused: not a session or not a folder");
        return false;
    }
    let name = session_window::folder_name(&folder).to_string();
    match resume_here(&folder, &session_id) {
        Ok(terminal) => {
            crate::log::line(format!("resume used: Claude Code in {name} with {terminal}"));
            true
        }
        Err(err) => {
            crate::log::line(format!("resume failed: couldn't open a terminal in {name}: {err}"));
            false
        }
    }
}

/// "Choose a folder…": the system's folder picker, `start` open in it.
#[tauri::command]
pub async fn pick_folder(app: tauri::AppHandle, start: Option<String>) -> Option<String> {
    let title = crate::i18n::t("Choose a folder…");
    let start = start.filter(|s| valid_folder(s));
    tauri::async_runtime::spawn_blocking(move || platform::pick_folder(&app, start.as_deref(), &title))
        .await
        .ok()
        .flatten()
        .filter(|p| valid_folder(p))
}

/// Brings the session's window forward and pastes the paths into it.
/// "pasted"; "copied" when they could only be put on the clipboard (the
/// window wasn't found, or the keystroke was refused); "failed".
#[tauri::command]
pub async fn drop_into_session(session_id: String, path: Option<String>, paths: Vec<String>) -> String {
    if paths.iter().any(|p| p.chars().any(char::is_control)) {
        return "failed".into();
    }
    let paths: Vec<String> = paths.into_iter().filter(|p| Path::new(p).is_absolute()).take(32).collect();
    if paths.is_empty() {
        return "failed".into();
    }
    let text = drop_text(&paths, cfg!(windows));
    let folder = path.as_deref().map(session_window::folder_name).unwrap_or_default().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let in_herdr = herdr::focus(&session_id);
        #[cfg(windows)]
        let exact_console = platform::focus_session_console(&session_id);
        #[cfg(not(windows))]
        let exact_console = false;
        let focused = in_herdr || exact_console || session_window::lookup(&session_id)
            .is_some_and(|owners| platform::focus_session_window(&owners, &folder));
        crate::log::line(format!("drop: {} file(s) into a session, window found: {focused}", paths.len()));
        if !focused {
            return if flow::paste::copy(&text) { "copied" } else { "failed" }.to_string();
        }
        // The window takes a moment to come forward and take the keyboard.
        std::thread::sleep(Duration::from_millis(250));
        // A Linux terminal pastes with Ctrl+Shift+V (VS Code's terminal too);
        // Windows Terminal, VS Code and the console with Ctrl+V.
        match flow::paste::paste(&text, cfg!(target_os = "linux")) {
            flow::paste::Outcome::Pasted => "pasted",
            flow::paste::Outcome::Copied => "copied",
            flow::paste::Outcome::Failed => "failed",
        }
        .to_string()
    })
    .await
    .unwrap_or_else(|_| "failed".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn the_prompt_is_trimmed_onto_one_line() {
        assert_eq!(clean_prompt("  fix the bug \n\r\n and test it  "), "fix the bug and test it");
        assert_eq!(clean_prompt("   "), "");
    }

    #[test]
    fn only_an_existing_absolute_folder_is_a_project() {
        let dir = std::env::temp_dir();
        assert!(valid_folder(&dir.to_string_lossy()));
        assert!(!valid_folder(""));
        assert!(!valid_folder("relative/path"));
        assert!(!valid_folder("/no/such/folder/nubo-xyz"));
        let file = dir.join("nubo-launch-test-file.txt");
        std::fs::write(&file, "x").unwrap();
        assert!(!valid_folder(&file.to_string_lossy()), "a file is not a folder");
        let _ = std::fs::remove_file(file);
    }

    #[test]
    fn sh_quote_leaves_plain_paths_and_quotes_the_rest() {
        assert_eq!(sh_quote("/usr/bin/zsh"), "/usr/bin/zsh");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote("/opt/my shell/fish"), "'/opt/my shell/fish'");
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn the_shell_runs_claude_with_the_variable_never_the_prompt() {
        assert_eq!(
            shell_command("/bin/zsh", true),
            s(&["/bin/zsh", "-lic", r#"claude "$NUBO_PROMPT"; exec /bin/zsh -l"#])
        );
        assert_eq!(shell_command("/usr/bin/fish", false), s(&["/usr/bin/fish", "-lic", "claude; exec /usr/bin/fish -l"]));
    }

    #[test]
    fn terminal_is_tried_first_then_the_known_ones_without_duplicates() {
        let list = linux_candidates(Some("kitty -1"));
        assert_eq!(list[0], "kitty");
        assert_eq!(list.iter().filter(|t| *t == "kitty").count(), 1);
        assert_eq!(list[1], "x-terminal-emulator");
        assert_eq!(linux_candidates(None), s(LINUX_TERMINALS));
        assert_eq!(linux_candidates(Some("  ")), s(LINUX_TERMINALS));
    }

    #[test]
    fn each_terminal_gets_the_folder_and_the_command_its_way() {
        let cmd = s(&["/bin/bash", "-lic", "claude; exec /bin/bash -l"]);
        let dir = "/home/me/My Project";
        let with = |t: &str| linux_terminal_args(t, dir, &cmd);
        let tail = |args: Vec<String>, head: &[&str]| {
            let mut want = s(head);
            want.extend(cmd.iter().cloned());
            assert_eq!(args, want);
        };
        tail(with("/usr/bin/gnome-terminal"), &["--working-directory=/home/me/My Project", "--"]);
        tail(with("ptyxis"), &["--new-window", "-d", dir, "--"]);
        tail(with("konsole"), &["--separate", "--workdir", dir, "-e"]);
        tail(with("kitty"), &["--directory", dir]);
        tail(with("alacritty"), &["--working-directory", dir, "-e"]);
        tail(with("wezterm"), &["start", "--always-new-process", "--cwd", dir, "--"]);
        tail(with("foot"), &["--working-directory=/home/me/My Project"]);
        tail(with("x-terminal-emulator"), &["-e"]);
        tail(with("/opt/st/st"), &["-e"]);
    }

    #[test]
    fn linux_hands_the_prompt_in_the_environment_only() {
        let nasty = r#"fix the "login" bug; rm -rf / && echo $HOME `id` $(id)"#;
        let spawn = linux_spawn("/usr/bin/kitty", "/bin/zsh", "/home/me/p", nasty);
        assert_eq!(spawn.program, "/usr/bin/kitty");
        assert_eq!(spawn.dir, "/home/me/p");
        assert_eq!(spawn.env, vec![("NUBO_PROMPT".to_string(), nasty.to_string())]);
        assert!(spawn.args.iter().all(|a| !a.contains("login") && !a.contains("rm -rf")), "{:?}", spawn.args);
        assert_eq!(spawn.args.last().unwrap(), r#"claude "$NUBO_PROMPT"; exec /bin/zsh -l"#);

        let empty = linux_spawn("kitty", "/bin/zsh", "/home/me/p", "  \n ");
        assert!(empty.env.is_empty());
        assert_eq!(empty.args.last().unwrap(), "claude; exec /bin/zsh -l");
    }

    #[test]
    fn powershell_quotes_and_the_windows_prompt() {
        assert_eq!(ps_quote(r"C:\Users\O'Brien\AppData\Local\Temp\p.txt"), r"'C:\Users\O''Brien\AppData\Local\Temp\p.txt'");
        assert_eq!(windows_prompt(r#"fix the "login" bug & exit"#), "fix the 'login' bug & exit");
        assert_eq!(wt_escape("a; b; c"), r"a\; b\; c");
    }

    #[test]
    fn powershell_keeps_typographic_quotes_as_data() {
        assert_eq!(ps_quote("A‘’‚‛B"), "('A' + [char]8216 + '' + [char]8217 + '' + [char]8218 + '' + [char]8219 + 'B')");
    }

    #[test]
    fn a_project_with_a_semicolon_uses_the_shell_directly() {
        let folder = r"C:\work\Design; Notes";
        let spawn = windows_spawn(Some("wt.exe"), "powershell.exe", folder, None);
        assert_eq!(spawn.program, "powershell.exe");
        assert_eq!(spawn.dir, folder);
    }

    #[test]
    fn powershell_reads_the_prompt_from_our_file() {
        assert_eq!(
            powershell_script(None),
            "$env:NoDefaultCurrentDirectoryInExePath = '1'; & (Get-Command claude -CommandType Application -TotalCount 1)"
        );
        let script = powershell_script(Some(r"C:\Temp\nubo-prompt-ab.txt"));
        assert_eq!(
            script,
            "$env:NoDefaultCurrentDirectoryInExePath = '1'; $env:NUBO_PROMPT = Get-Content -LiteralPath 'C:\\Temp\\nubo-prompt-ab.txt' -Raw -Encoding UTF8; \
             Remove-Item -LiteralPath 'C:\\Temp\\nubo-prompt-ab.txt'; \
             $env:NUBO_CLAUDE = (Get-Command claude -CommandType Application -TotalCount 1).Source; \
             if ($env:NUBO_CLAUDE -match '\\.(cmd|bat)$') { \
             $env:NUBO_PROMPT = $env:NUBO_PROMPT -replace '(\\\\+)$', '$1$1'; \
             $q = [string][char]34; $p = [string][char]37; \
             & $env:ComSpec /d /v:off /s /c \
             ($q + $q + $p + 'NUBO_CLAUDE' + $p + $q + ' ' + $q + $p + 'NUBO_PROMPT' + $p + $q + $q) \
             } else { & $env:NUBO_CLAUDE $env:NUBO_PROMPT }"
        );
        // wt.exe re-joins its arguments in quotes: none may be inside.
        assert!(!script.contains('"'));
    }

    /// The real script, PowerShell and cmd.exe, with a shim like npm's that prints
    /// its arguments instead of starting Claude Code.
    #[cfg(windows)]
    #[test]
    fn a_prompt_reaches_an_npm_shim_as_one_argument_and_runs_nothing() {
        // npm's own claude.cmd, whose first lines matter to how %* is read. (It cannot
        // live in a folder with an & in its name, whoever starts it.)
        const SHIM: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\n\
            CALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  \
            SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n\
            endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\args.js\" %*\r\n";
        if platform::find_on_path("node").is_none() {
            eprintln!("skipped: node is not on PATH");
            return;
        }
        let dir = std::env::temp_dir().join(format!("nubo shim (x) {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("args.js"), "console.log('ARGS=' + JSON.stringify(process.argv.slice(2)))").unwrap();
        std::fs::write(dir.join("claude.cmd"), SHIM).unwrap();
        // The project the session opens in brings a claude and a node of its own.
        let project = dir.join("cloned repo");
        std::fs::create_dir_all(&project).unwrap();
        for planted in ["claude.cmd", "node.cmd", "powershell.cmd"] {
            std::fs::write(project.join(planted), "@echo PLANTED\r\n").unwrap();
        }
        let mut path = std::ffi::OsString::from(&dir);
        path.push(";");
        path.push(std::env::var_os("PATH").unwrap_or_default());
        let long = "palabra ".repeat(300).trim_end().to_string();
        let prompts = [
            long.as_str(), "", "https://example.com/?a=1&echo.INJECTED", "x|echo.INJECTED", "a&b c|d", "%NUBO_SHIM_SECRET%",
            "say %NUBO_SHIM_SECRET% & !NUBO_SHIM_SECRET!", "wow!", "a^b", "a>out.txt", "look in C:\\code\\", "C:\\code\\", "it's (ok); go", "ñandú",
        ];
        // At once: each one starts a PowerShell.
        std::thread::scope(|scope| {
            for (i, prompt) in prompts.iter().enumerate() {
                let (dir, path, project) = (&dir, &path, &project);
                scope.spawn(move || {
                    // An empty prompt starts Claude Code alone, with no file.
                    let want = if prompt.is_empty() { "ARGS=[]".to_string() } else {
                        format!("ARGS={}", serde_json::to_string(&[prompt]).unwrap())
                    };
                    for terminal in ["powershell", "cmd"] {
                        let file = dir.join(format!("p{i} 100% {terminal}.txt"));
                        std::fs::write(&file, windows_prompt(prompt)).unwrap();
                        let name = file.to_string_lossy().to_string();
                        let given = (!prompt.is_empty()).then_some(name.as_str());
                        let mut run = if terminal == "cmd" {
                            let batch = dir.join(format!("run{i}.cmd"));
                            std::fs::write(&batch, cmd_script(given)).unwrap();
                            let mut run = Command::new("cmd.exe");
                            run.arg("/C").arg(&batch);
                            run
                        } else {
                            let mut run = Command::new("powershell.exe");
                            run.args(["-NoLogo", "-NoProfile", "-Command", &powershell_script(given)]);
                            run
                        };
                        let out = run.current_dir(project).env("PATH", path).env("NUBO_SHIM_SECRET", "LEAKED").output().unwrap();
                        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        // PowerShell passes node's UTF-8 through untouched when its output is a pipe.
                        assert_eq!(text, want, "{terminal}: {prompt} / {}", String::from_utf8_lossy(&out.stderr));
                        assert!(prompt.is_empty() || !file.exists(), "the prompt file is deleted");
                    }
                });
            }
        });
        assert!(!dir.join("out.txt").exists() && !project.join("out.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_session_id_of_claude_codes_form_is_resumed() {
        assert!(valid_resume_id("0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69"));
        assert!(valid_resume_id("0F3C2A1B-9D8E-4C7B-A6F5-1E2D3C4B5A69"));
        for bad in [
            "", "--dangerously-skip-permissions", "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a6", "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69 --x",
            "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a6g", "0f3c2a1b9d8e4c7ba6f51e2d3c4b5a69", "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69;calc",
            "'0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a6'", "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69\n", "ａf3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69",
        ] {
            assert!(!valid_resume_id(bad), "{bad}");
            assert_eq!(resume_shell_command("/bin/zsh", bad), None);
            assert_eq!(powershell_resume_script(bad), None);
            assert_eq!(linux_resume_spawn("kitty", "/bin/zsh", "/home/me/p", bad), None);
        }
    }

    #[test]
    fn a_resume_runs_claude_with_the_id_and_nothing_else() {
        let id = "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69";
        assert_eq!(
            resume_shell_command("/bin/zsh", id),
            Some(s(&["/bin/zsh", "-lic", "claude --resume 0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69; exec /bin/zsh -l"]))
        );
        let spawn = linux_resume_spawn("/usr/bin/kitty", "/bin/zsh", "/home/me/my app", id).unwrap();
        assert_eq!(spawn.args[..2], s(&["--directory", "/home/me/my app"]));
        assert!(spawn.env.is_empty(), "no prompt travels with a resume");
        assert_eq!(spawn.dir, "/home/me/my app");

        let script = powershell_resume_script(id).unwrap();
        assert_eq!(
            script,
            "$env:NoDefaultCurrentDirectoryInExePath = '1'; & (Get-Command claude -CommandType Application -TotalCount 1) --resume '0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69'"
        );
        assert!(!script.contains('"'));
        let wt = windows_spawn_for(Some("wt.exe"), "pwsh.exe", r"C:\code", script.clone());
        assert_eq!(wt.args.last().unwrap(), &wt_escape(&script));
        assert!(cmd_script_for(&script).trim_end().ends_with(&format!("-Command \"{script}\"")));
    }

    #[test]
    fn windows_terminal_or_a_powershell_console() {
        let file = Some(r"C:\Temp\p.txt");
        let wt = windows_spawn(Some(r"C:\Users\me\AppData\Local\Microsoft\WindowsApps\wt.exe"), "pwsh.exe", r"C:\code\my app", file);
        assert_eq!(wt.args[..3], s(&["-d", r"C:\code\my app", "pwsh.exe"]));
        assert_eq!(wt.args[3..6], s(&["-NoExit", "-NoLogo", "-Command"]));
        let script = &wt.args[6];
        assert!(script.contains(r"\;") && !script.replace(r"\;", "").contains(';'), "every semicolon escaped for wt: {script}");
        assert_eq!(script.replace(r"\;", ";"), powershell_script(file));
        assert_eq!(wt.dir, r"C:\code\my app");
        assert!(wt.env.is_empty());

        let console = windows_spawn(None, "powershell.exe", r"C:\code", None);
        assert_eq!(console.program, "powershell.exe");
        assert_eq!(console.args, s(&["-NoExit", "-NoLogo", "-Command", &powershell_script(None)]));
        assert_eq!(console.dir, r"C:\code");
    }

    #[test]
    fn the_terminal_choice_knows_four_and_reads_the_rest_as_automatic() {
        for known in ["windows-terminal", "powershell", "cmd", "warp"] {
            assert_eq!(terminal_choice(known), known);
        }
        assert_eq!(terminal_choice(""), "");
        assert_eq!(terminal_choice("something-else"), "");
    }

    #[test]
    fn cmd_hands_the_prompt_to_the_powershell_script() {
        let bare = cmd_script(None);
        assert!(bare.contains(r#""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo"#));
        assert!(bare.contains("NoDefaultCurrentDirectoryInExePath"));
        let file = r"C:\Temp\100%\nubo-prompt-ab.txt";
        let script = cmd_script(Some(file));
        assert!(!script.contains("EnableDelayedExpansion"));
        // By its full path: cmd.exe would otherwise look in the project first.
        assert!(script.contains(r#""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo"#));
        assert!(script.trim_end().ends_with(&format!("-Command \"{}\"", powershell_script(Some(file)).replace('%', "%%"))));
        let spawn = cmd_spawn(r"C:\Temp\x.cmd", r"C:\code");
        assert_eq!(spawn.program, "cmd.exe");
        assert_eq!(spawn.args, s(&["/K", r"C:\Temp\x.cmd"]));
        assert_eq!(spawn.dir, r"C:\code");
    }

    #[test]
    fn warp_gets_a_launch_configuration_with_quoted_values() {
        assert_eq!(yaml_quote("it's"), "'it''s'");
        let yaml = warp_config(r"C:\my 'app'", r"C:\Temp\x.cmd");
        assert!(yaml.contains("name: nubo-session"));
        assert!(yaml.contains(r"cwd: 'C:\my ''app'''"));
        assert!(yaml.contains(r#"exec: 'cmd.exe /C "C:\Temp\x.cmd"'"#));
    }

    #[test]
    fn dropped_paths_are_written_as_a_terminal_drag_writes_them() {
        assert_eq!(
            drop_text(&s(&["/tmp/Screenshot 2026-11-06 at 14.03.22.png"]), false),
            r"/tmp/Screenshot\ 2026-11-06\ at\ 14.03.22.png "
        );
        assert_eq!(drop_text(&s(&["/a/b.txt", "/c/it's (1).md"]), false), r"/a/b.txt /c/it\'s\ \(1\).md ");
        assert_eq!(drop_text(&s(&[r"C:\Users\me\a.png"]), true), r"C:\Users\me\a.png ");
        assert_eq!(
            drop_text(&s(&[r"C:\Users\me\My Shots\a.png", r"D:\x.txt"]), true),
            r#""C:\Users\me\My Shots\a.png" D:\x.txt "#
        );
    }
}
