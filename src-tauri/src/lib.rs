// Nubo for Windows — app wiring and the commands the island calls.

mod agent_hooks;
mod agents;
mod agy_approvals;
mod agy_rules;
mod chat;
mod claude;
mod claude_code;
mod cli_relay;
mod codex_plan;
mod config_file;
mod configuration;
mod desktop;
mod dock;
mod files;
mod flow;
mod github;
mod herdr;
mod hooks;
mod i18n;
mod identity;
mod integrations;
mod calcom;
mod island;
mod launch;
mod local_chat;
mod log;
mod mail;
mod net;
mod notes;
mod openai_compat;
mod phone_link;
mod pipe;
mod power;
mod platform;
#[cfg(target_os = "linux")]
mod portal;
mod recap;
mod secrets;
mod session_window;
mod settings;
mod shortcuts;
mod sounds;
mod speech;
mod lyrics;
mod snippets;
mod todo;
mod spotify;
mod tray;
mod update;
mod voice;
#[cfg(windows)]
mod webview_drop;
mod webview_memory;
mod whatsapp;

use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::{ManagerExt, MacosLauncher};

use chat::{Chat, ChatContext, ChatReply, ModelInfo};
use files::DroppedFile;
use hooks::{HookPreview, HookStatus};
use island::{PollGate, ScreenInfo};
use pipe::Pending;
use settings::Settings;

pub struct Shared {
    pub settings: Mutex<Settings>,
    pub gate: Arc<PollGate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInfo {
    settings: Settings,
    screen: ScreenInfo,
    version: String,
    hook_path: String,
    packaged: bool,
    paused: bool,
    tutorial_pending: bool,
    /// False where the OS has no global cursor (Wayland): the page then reports
    /// the cursor from its own mouse events.
    cursor_poll: bool,
}

#[tauri::command]
fn boot(app: AppHandle, shared: State<Shared>) -> BootInfo {
    let mut settings = shared.settings.lock().unwrap().clone();
    // The real state of ~/.claude/settings.json wins over whatever we stored.
    let hooks_status = hooks::status();
    settings.hooks_installed = hooks_status.installed;
    settings.plan_relay_installed = hooks_status.plan_relay_installed;
    let screen = island::screen_info(&app, &settings.screen);
    let tutorial_pending = !launched_at_login() && settings.tutorial_pending.unwrap_or(false);
    BootInfo {
        settings,
        screen,
        version: env!("CARGO_PKG_VERSION").to_string(),
        hook_path: settings::hook_exe_path().to_string_lossy().to_string(),
        packaged: platform::is_packaged(),
        paused: integrations::PAUSED.load(Ordering::Relaxed),
        tutorial_pending,
        cursor_poll: platform::CURSOR_POLL,
    }
}

/// Puts `next` in memory once it is on disk; a write that fails changes nothing.
fn replace_saved(current: &mut Settings, next: Settings, write: impl FnOnce(&Settings) -> std::io::Result<()>) -> Result<(), String> {
    if let Err(err) = write(&next) {
        log::line(format!("could not save settings: {err}"));
        return Err(err.to_string());
    }
    *current = next;
    Ok(())
}

/// What a window's `settings` may change of the `current` ones: the Hub all but what has its own command, the island
/// only what its own card offers, any other window nothing.
fn allowed_settings(window: &str, current: &Settings, settings: Settings) -> Result<Settings, String> {
    let mut settings = match window {
        HUB_LABEL => settings,
        island::WINDOW_LABEL => {
            let mut allowed = current.clone();
            allowed.sound_enabled = settings.sound_enabled;
            if !["all","agents","reminders","updates","integrations","nubo"].contains(&settings.notification_filter.as_str()) {
                return Err("Invalid notification filter.".into());
            }
            allowed.notification_filter = settings.notification_filter;
            allowed.notification_unread = settings.notification_unread;
            allowed.sound_volume = settings.sound_volume;
            allowed.auto_close_interval = settings.auto_close_interval;
            allowed.active_integrations = settings.active_integrations;
            allowed.model = settings.model;
            allowed.chat_provider = settings.chat_provider;
            allowed.chat_models = settings.chat_models;
            allowed
        }
        _ => return Err("Settings cannot be saved from this window.".into()),
    };
    // Where Nubo sits on the desktop is desktop.rs's to say, not a webview's.
    settings.desktop_nubo = current.desktop_nubo.clone();
    settings.screen = current.screen.clone();
    settings.island_dock = current.island_dock;
    settings.pill_outfits = current.pill_outfits.clone();
    // Same for the phone link: only its own commands turn it on or off.
    settings.phone_link = current.phone_link;
    settings.phone_chat = current.phone_chat;
    settings.phone_details = current.phone_details;
    settings.phone_answers = current.phone_answers;
    settings.phone_diffs = current.phone_diffs;
    settings.phone_usage = current.phone_usage;
    settings.phone_recap = current.phone_recap;
    settings.phone_services = current.phone_services.clone();
    settings.phone_relay = current.phone_relay;
    settings.phone_relay_url = current.phone_relay_url.clone();
    settings.phone_chat_models = current.phone_chat_models.clone();
    // Antigravity approvals: only their own switch changes them (agy_approvals.rs).
    settings.agy_approvals_enabled = current.agy_approvals_enabled;
    settings.tutorial_pending = current.tutorial_pending;
    Ok(settings)
}

#[tauri::command]
fn save_settings(window: WebviewWindow, app: AppHandle, shared: State<Shared>, settings: Settings) -> Result<(), String> {
    let (settings, autostart_changed, shortcuts_changed) = {
        let mut current = shared.settings.lock().unwrap();
        let settings = allowed_settings(window.label(), &current, settings)?;
        let autostart_changed = current.autostart != settings.autostart;
        let shortcuts_changed = current.shortcuts != settings.shortcuts;
        // Not written, not applied: the window says so and shows what is really saved.
        replace_saved(&mut current, settings, settings::save)?;
        (current.clone(), autostart_changed, shortcuts_changed)
    };
    if autostart_changed && !platform::is_packaged() {
        let manager = app.autolaunch();
        let result = if settings.autostart { manager.enable() } else { manager.disable() };
        if let Err(err) = result {
            eprintln!("[nubo] autostart: {err}");
        }
    }
    integrations::settings_saved(&app, &settings.active_integrations);
    spotify::sync(&app, &settings.active_integrations);
    whatsapp::sync(&settings.active_integrations);
    if shortcuts_changed {
        shortcuts::apply(&app, &settings.shortcuts);
    }
    if i18n::set_picked(&settings.language) {
        language_changed(&app);
    }
    // Keep the other window in step (island ⇄ settings window).
    let _ = app.emit("settings-changed", settings);
    Ok(())
}

#[tauri::command]
fn set_pill_outfit(shared: State<Shared>, pill_id: String, outfit: String) -> Result<bool, String> {
    if pill_id.is_empty() || pill_id.len() > 128 || pill_id.chars().any(char::is_control)
        || !phone_link::OUTFIT_CHOICES.contains(&outfit.as_str())
    {
        return Err("invalid wardrobe selection".into());
    }
    let mut current = shared.settings.lock().unwrap();
    let mut updated = current.clone();
    updated.pill_outfits.insert(pill_id, outfit);
    settings::save(&updated).map_err(|err| err.to_string())?;
    *current = updated;
    Ok(true)
}

/// The island reports the system's languages at launch, for "System" in
/// Settings → Language (WebView2 and WebKitGTK know them best).
#[tauri::command]
fn set_system_languages(app: AppHandle, languages: Vec<String>) {
    if i18n::set_system(languages) {
        language_changed(&app);
    }
}

/// What Rust labels itself follows the new language: the tray menu and the
/// settings window's title. The webviews switch on their own.
fn language_changed(app: &AppHandle) {
    tray::retitle(app);
    if let Some(window) = app.get_webview_window(HUB_LABEL) {
        let _ = window.set_title("Nubo");
    }
}

/// Hidden island → shrink the window to the invisible wake strip and park the
/// cursor poll; anything else → full panel and 60 Hz polling.
#[tauri::command]
fn set_collapsed(app: AppHandle, shared: State<Shared>, collapsed: bool, width: Option<f64>, height: Option<f64>) {
    if collapsed { island::cancel_move(&app); }
    let pref = shared.settings.lock().unwrap().screen.clone();
    shared.gate.collapsed.store(collapsed, Ordering::Relaxed);
    // An older page sends no size: the wake strip, as before.
    let size = island::clamp_collapsed(
        (width.unwrap_or(island::STRIP_W), height.unwrap_or(island::STRIP_H)),
        island::placement(&app).edge,
    );
    *shared.gate.collapsed_size.lock().unwrap() = size;
    // The poll stops first: a tick of it after this could make the closed
    // island click-through again (see spawn_cursor_poll).
    if collapsed {
        shared.gate.set_active(false);
    }
    island::apply_geometry(&app, &pref, collapsed.then_some(size));
    // The closed island must always take the mouse, and a resize invalidates the flag.
    island::refresh_click_through(&app, &shared.gate);
    shared.gate.set_active(!collapsed);
    platform::set_pointer_watch(!collapsed);
}

/// The front end pushes the island shape; Rust decides click-through from it.
#[tauri::command]
fn set_island_rect(app: AppHandle, shared: State<Shared>, x: f64, y: f64, width: f64, height: f64) {
    shared.gate.set_rect(island::IslandRect { x, y, w: width, h: height });
    // Without the cursor poll the input region is the click-through: it follows the island.
    if !platform::CURSOR_POLL {
        island::refresh_click_through(&app, &shared.gate);
    }
}

#[tauri::command]
fn focus_window(app: AppHandle, focused: bool) {
    let Some(win) = island::window(&app) else { return };
    platform::set_activating(&win, focused);
    if focused {
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn reposition(app: AppHandle, shared: State<Shared>) {
    if shared.gate.is_moving() { return; }
    let pref = shared.settings.lock().unwrap().screen.clone();
    let collapsed = shared.gate.collapsed.load(Ordering::Relaxed);
    let size = *shared.gate.collapsed_size.lock().unwrap();
    island::apply_geometry(&app, &pref, collapsed.then_some(size));
}

/// The panel is laid out in CSS px against the window's own scale. If the webview
/// reports a different devicePixelRatio (it ends up bigger than the window and gets
/// cut), correct its zoom so one CSS px is one logical px again.
#[tauri::command]
async fn fit_zoom(app: AppHandle, dpr: f64) -> bool {
    let Some(win) = island::window(&app) else { return false };
    #[cfg(windows)]
    {
        let _ = dpr;
        island::fit_webview_zoom(&win).await
    }
    #[cfg(not(windows))]
    {
        let scale = win.scale_factor().unwrap_or(1.0);
        static ZOOM: std::sync::Mutex<f64> = std::sync::Mutex::new(1.0);
        let mut zoom = ZOOM.lock().unwrap();
        let Some(new_zoom) = island::calculate_zoom_correction(*zoom, scale, dpr) else { return false };
        if win.set_zoom(new_zoom).is_err() { return false; }
        *zoom = new_zoom;
        true
    }
}


/// The displays the island can be pinned to, for Settings.
#[tauri::command]
fn list_monitors(app: AppHandle) -> Vec<island::MonitorChoice> {
    island::monitor_choices(&app)
}

#[tauri::command]
fn open_url(url: String) {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return;
    }
    platform::open_url(&url);
}

/// Opens a GitLab link only when it belongs to the configured instance. This
/// also covers self-hosted installations without exposing their token.
#[tauri::command]
fn open_gitlab_url(url: String) {
    let base = secrets::get("gitlab-url").unwrap_or_else(|| "https://gitlab.com".into());
    let (Ok(target), Ok(instance)) = (reqwest::Url::parse(&url), reqwest::Url::parse(base.trim())) else { return };
    if is_forge_instance_url(&target, &instance) {
        open_url(url);
    }
}

fn is_forge_instance_url(target: &reqwest::Url, instance: &reqwest::Url) -> bool {
    if !matches!(target.scheme(), "http" | "https")
        || target.scheme() != instance.scheme()
        || target.host_str() != instance.host_str()
        || target.port_or_known_default() != instance.port_or_known_default()
    {
        return false;
    }
    let base = instance.path().trim_end_matches('/');
    base.is_empty() || target.path() == base || target.path().starts_with(&format!("{base}/"))
}

/// The configured Gitea address is a credential-store value, so the island
/// asks Rust to open it instead of ever receiving it.
#[tauri::command]
fn open_gitea() {
    if let Some(url) = secrets::get("gitea-url") {
        open_url(url);
    }
}

#[tauri::command]
fn open_gitea_url(url: String) {
    let (Ok(target), Some(base)) = (reqwest::Url::parse(&url), secrets::get("gitea-url")) else { return };
    let Ok(instance) = reqwest::Url::parse(&base) else { return };
    if is_forge_instance_url(&target, &instance) {
        open_url(url);
    }
}

/// "Open terminal" opens the working folder in VS Code when `code` is on PATH,
/// and falls back to the file manager otherwise.
#[tauri::command]
fn open_in_vscode(path: Option<String>) -> bool {
    // No shell anywhere near this. The path is a project folder chosen by
    // whoever is using Claude Code, and a shell would happily read `&`, `^`, `%`
    // or `$` in a folder name as syntax. Finding the launcher ourselves and
    // handing the path over as a separate argument keeps it a path.
    let path = path.filter(|p| !p.is_empty());
    // It arrives in a hook payload: only an existing folder, given by its full
    // path, goes any further. `code` would read `--something` as an option, and
    // xdg-open would launch a file with whatever handles its type.
    if let Some(p) = path.as_deref() {
        let p = std::path::Path::new(p);
        if !(p.is_absolute() && p.is_dir()) {
            return false;
        }
    }
    if let Some(code) = platform::find_on_path("code") {
        let mut cmd = Command::new(code);
        if let Some(p) = path.as_deref() {
            cmd.arg(p);
        }
        if platform::no_console(&mut cmd).spawn().is_ok() {
            return true;
        }
    }
    if let Some(p) = path.as_deref() {
        platform::reveal_folder(p);
    }
    false
}

/// "Open terminal": brings forward the terminal or editor window the session
/// runs in, when it was found (see session_window.rs). A session in herdr also
/// gets its pane selected. Failure never starts a different application.
#[tauri::command]
async fn open_session(session_id: Option<String>, path: Option<String>, project_name: Option<String>) -> bool {
    // Bringing a window forward can wait for its program: never on the UI
    // thread, where a sync command runs, or the island would freeze with it.
    tauri::async_runtime::spawn_blocking(move || open_session_window(session_id, path, project_name)).await.unwrap_or(false)
}

fn open_session_window(session_id: Option<String>, path: Option<String>, project_name: Option<String>) -> bool {
    let in_herdr = session_id.as_deref().is_some_and(herdr::focus);
    let folder = path.as_deref().map(session_window::folder_name).unwrap_or_default().to_string();
    let owners = session_id.as_deref().and_then(session_window::lookup);
    #[cfg(windows)]
    {
        if in_herdr {
            return true;
        }
        if session_id.as_deref().is_some_and(platform::focus_session_console) {
            log::line("open session: exact console window");
            return true;
        }
        let project = project_name.as_deref().unwrap_or_default();
        if session_id.as_deref().is_some_and(session_window::is_warp) {
            let focused = platform::focus_warp_window(owners.as_deref().unwrap_or_default(), &folder, project, true);
            log::line(format!("open session: Warp host, focused={focused}"));
            if focused { return true; }
        }
        if owners.as_deref().is_some_and(|pids| platform::focus_session_window(pids, &folder)) {
            log::line("open session: remembered window");
            return true;
        }
        if session_id.as_deref().is_some_and(|session| platform::recover_session_window(session, &folder)) {
            log::line("open session: recovered live session process");
            return true;
        }
        // Why, and in which terminal, so the log can tell which ones fail.
        let window = session_id.as_deref().and_then(session_window::window);
        let warp = session_id.as_deref().is_some_and(session_window::is_warp);
        let reason = session_window::unavailable_reason(session_id.is_some(), owners.is_some(), window.is_some(), warp);
        let mut pids = owners.unwrap_or_default();
        pids.extend(window.map(|(_, pid)| pid));
        let terminal = if warp { "warp" } else if pids.is_empty() { "unknown" } else { platform::terminal_of(&pids) };
        log::line(format!("open session: origin window unavailable reason={reason} terminal={terminal}"));
        false
    }
    // Linux asks the display server, KWin or the terminal, which can take a
    // moment: the answer does not wait for it.
    #[cfg(target_os = "linux")]
    {
        let _ = project_name;
        let Some(owners) = owners else {
            return in_herdr;
        };
        std::thread::spawn(move || {
            let _ = platform::focus_session_window(&owners, &folder);
        });
        true
    }
}

#[tauri::command]
fn session_window_choices(window: tauri::WebviewWindow) -> Vec<session_window::WindowChoice> {
    if window.label() != island::WINDOW_LABEL { return Vec::new(); }
    #[cfg(windows)]
    return platform::session_window_choices();
    #[cfg(not(windows))]
    Vec::new()
}

/// Whether the session's own Claude Code process still runs; None where this
/// system cannot tell. "Open terminal" offers to resume only a session that
/// has ended (launch.rs), never a second copy of a live one.
#[tauri::command]
async fn session_alive(window: tauri::WebviewWindow, session_id: String) -> Option<bool> {
    if window.label() != island::WINDOW_LABEL { return None; }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || Some(platform::session_process_alive(&session_id))).await.ok().flatten();
    #[cfg(not(windows))]
    { let _ = session_id; None }
}

#[tauri::command]
async fn completion_in_foreground(window: tauri::WebviewWindow, session_id: String, agent: String) -> bool {
    if window.label() != island::WINDOW_LABEL { return false; }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::completion_in_foreground(&session_id, &agent)).await.unwrap_or(false);
    #[cfg(not(windows))]
    { let _ = (session_id, agent); false }
}

#[tauri::command]
async fn select_session_window(window: tauri::WebviewWindow, session_id: String, id: String) -> bool {
    if window.label() != island::WINDOW_LABEL { return false; }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::select_session_window(&session_id, &id)).await.unwrap_or(false);
    #[cfg(not(windows))]
    { let _ = (session_id, id); false }
}

/// The Claude Desktop pill's target: the Claude app (Windows, and Linux with
/// Anthropic's .deb).
#[tauri::command]
fn open_claude_desktop() -> bool {
    platform::open_claude_desktop()
}

/// A passive Antigravity question belongs to its app, never a new terminal.
#[tauri::command]
fn open_antigravity() -> bool {
    #[cfg(windows)]
    return platform::focus_antigravity();
    #[cfg(not(windows))]
    false
}

/// Opens the Codex desktop protocol, targeting a local chat when known.
#[tauri::command]
fn open_codex_desktop(session_id: Option<String>) -> bool {
    let thread = session_id.as_deref().filter(|id| {
        id.len() == 36 && id.bytes().enumerate().all(|(index, byte)| {
            match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            }
        })
    });
    let uri = thread.map_or_else(|| "codex://".to_string(), |id| format!("codex://threads/{id}"));
    #[cfg(windows)]
    return platform::activate_protocol(&uri);
    #[cfg(target_os = "linux")]
    {
        if !platform::handles_scheme("codex") {
            return false;
        }
        platform::open_url(&uri);
        true
    }
}

/// The file behind a live diff, if it may be handed to the editor: an existing
/// regular file given by its full path. Anything else — a relative path, a
/// folder, a path `code` could read as an option — goes no further.
fn diff_file(path: &str) -> Option<&std::path::Path> {
    let p = std::path::Path::new(path);
    (p.is_absolute() && p.is_file()).then_some(p)
}

/// The diff card's ↗: opens the edited file in VS Code when `code` is on PATH,
/// otherwise shows its folder. The file itself is never opened by its type —
/// xdg-open or Explorer would run a script that Claude just wrote.
#[tauri::command]
fn open_file_in_vscode(path: String) -> bool {
    let Some(file) = diff_file(&path) else { return false };
    if let Some(code) = platform::find_on_path("code") {
        let mut cmd = Command::new(code);
        cmd.arg(file);
        if platform::no_console(&mut cmd).spawn().is_ok() {
            return true;
        }
    }
    if let Some(folder) = file.parent().filter(|d| d.is_dir()) {
        platform::reveal_folder(&folder.to_string_lossy());
    }
    false
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Tray → Pause. Paused means paused: the pollers stop talking to the network,
/// not just the island stopping showing things.
#[tauri::command]
fn set_paused(app: AppHandle, shared: State<Shared>, paused: bool) {
    integrations::set_paused(paused);
    shared.gate.pause_changed();
    let active = shared.settings.lock().unwrap().active_integrations.clone();
    spotify::sync(&app, &active);
    whatsapp::pause_changed();
    voice::sync(&app);
    flow::sync_pause(&app, paused);
}

// ── Claude Code hooks ─────────────────────────────────────────────────────────

#[tauri::command]
fn hooks_status() -> HookStatus {
    hooks::status()
}

/// Pill ID → whether that agent's hooks reach Nubo. Read-only.
#[tauri::command]
fn agent_hooks_status() -> std::collections::HashMap<String, bool> {
    agent_hooks::status()
}

/// Returns the diff the user has to look at before anything is written.
#[tauri::command]
fn hooks_preview(install: bool) -> Result<HookPreview, String> {
    hooks::preview(install)
}

/// Only ever called from an explicit click in the settings window.
#[tauri::command]
fn hooks_apply(
    window: WebviewWindow,
    app: AppHandle,
    shared: State<Shared>,
    install: bool,
    fingerprint: String,
) -> Result<String, String> {
    require_settings_window(&window)?;
    // The fingerprint comes from the preview the user actually looked at, so a
    // settings.json that changed in between is refused rather than overwritten.
    let backup = hooks::write(install, &fingerprint)?;
    let updated = {
        let mut current = shared.settings.lock().unwrap();
        current.hooks_installed = install;
        if let Err(err) = settings::save(&current) {
            log::line(format!("could not save settings: {err}"));
        }
        current.clone()
    };
    let _ = app.emit("settings-changed", updated);
    Ok(backup)
}

// ── Other agents' hooks and plugins ──────────────────────────────────────────

#[tauri::command]
fn agent_hooks_list() -> Vec<agents::AgentStatus> {
    agents::list()
}

/// The diff the user has to look at before anything is written.
#[tauri::command]
fn agent_hooks_preview(agent: String, install: bool) -> Result<config_file::Plan, String> {
    agents::preview(&agent, install)
}

/// Only ever called from an explicit click in the settings window, with the
/// fingerprint of the preview the user looked at.
#[tauri::command]
fn agent_hooks_apply(window: WebviewWindow, agent: String, install: bool, fingerprint: String) -> Result<String, String> {
    require_settings_window(&window)?;
    let backups = agents::apply(&agent, install, &fingerprint)?;
    let done = if install { "installed" } else { "removed" };
    log::line(format!("agent hooks {done} for {agent}"));
    Ok(backups)
}

// ── Plan usage ────────────────────────────────────────────────────────────────

/// The diff of putting the plan usage relay into (or taking it out of) the
/// status line, before anything is written.
#[tauri::command]
fn status_line_preview(install: bool) -> Result<HookPreview, String> {
    hooks::status_line_preview(install)
}

/// Only ever called from an explicit click in the settings window.
#[tauri::command]
fn status_line_apply(
    window: WebviewWindow,
    app: AppHandle,
    shared: State<Shared>,
    install: bool,
    fingerprint: String,
) -> Result<String, String> {
    require_settings_window(&window)?;
    let backup = hooks::status_line_write(install, &fingerprint)?;
    let updated = {
        let mut current = shared.settings.lock().unwrap();
        current.plan_relay_installed = install;
        // As on the Mac: taking the relay out turns the pill off with it.
        if !install {
            current.show_plan_in_notch = false;
            current.show_plan_in_compact_island = false;
        }
        if let Err(err) = settings::save(&current) {
            log::line(format!("could not save settings: {err}"));
        }
        current.clone()
    };
    let _ = app.emit("settings-changed", updated);
    Ok(backup)
}

/// Confirm a turn through the local Codex transcript when its Stop hook was missed.
#[tauri::command]
async fn codex_turn_result(path: String, session_id: String, turn_id: String) -> Option<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || codex_plan::turn_result(&path, &session_id, &turn_id))
        .await.ok().flatten()
}

/// Codex plan usage, asked of the Codex CLI (`codex app-server`) when its pill
/// shows. Off the main thread: it can take a few seconds.
#[tauri::command]
async fn codex_plan_usage() -> Option<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(codex_plan::read).await.ok().flatten()
}

#[tauri::command]
fn approval_decision(app: AppHandle, request_id: String, decision: String) {
    // The recap counts it once it has reached the relay (pipe.rs).
    pipe::answer(&app, &request_id, &decision);
}

/// An option picked on the island for a question Claude Code asked.
#[tauri::command]
fn approval_answer(
    app: AppHandle,
    request_id: String,
    answers: std::collections::HashMap<String, serde_json::Value>,
) {
    // An answered question is not an Allow / Deny: nothing for the recap.
    recap::forget_request(&app, &request_id);
    pipe::answer_question(&app, &request_id, &answers);
}

/// The island has the card on screen, so the long wait for a human may begin.
/// Until this arrives the relay only waits a few hundred milliseconds, which is
/// what stops a paused or unresponsive island from freezing Claude Code.
#[tauri::command]
fn approval_ack(app: AppHandle, request_id: String) {
    pipe::acknowledge(&app, &request_id);
}

/// Nobody can act on this request — the island is paused, or another card is
/// already up. Claude Code falls back to asking in the terminal immediately.
/// `reason` says why, for the log (an older island sends none).
#[tauri::command]
fn approval_decline(app: AppHandle, request_id: String, reason: Option<String>) {
    recap::forget_request(&app, &request_id);
    pipe::decline(&app, &request_id, reason.as_deref());
}

// ── Chat, files and secrets ───────────────────────────────────────────────────

/// One chat turn with the provider picked in the chat view. API keys and any
/// file bytes stay on the Rust side.
#[tauri::command]
async fn chat_send(
    app: AppHandle,
    shared: State<'_, Shared>,
    chat: State<'_, Chat>,
    query: String,
    context: Option<ChatContext>,
    mail: Option<bool>,
) -> Result<ChatReply, String> {
    let settings = shared.settings.lock().unwrap().clone();
    let turn = async {
        // The chat's Mail switch: the latest Outlook messages ride with this request, and how
        // to write a plan (mail/plan.rs) that runs only after a click.
        let mail = match mail {
            Some(true) => Some(mail::latest(&query).await),
            _ => None,
        };
        chat::send(&app, &chat, &settings, chat::Question { text: query, mail }, context).await
    };
    chat.stoppable(turn).await.unwrap_or_else(|| Err(i18n::t("Cancelled")))
}

/// The Stop button of the chat: the answer being written is dropped.
#[tauri::command]
fn chat_stop(chat: State<Chat>) {
    chat.stop();
}

/// The models a provider offers, for the picker in the chat view. Only asked
/// once the user picked that provider, and only with its key or address.
#[tauri::command]
async fn chat_models(shared: State<'_, Shared>, provider: String) -> Result<Vec<ModelInfo>, String> {
    let settings = shared.settings.lock().unwrap().clone();
    chat::models(&settings, &provider).await
}

/// The Claude API settings use their own key even when chat uses a CLI plan.
#[tauri::command]
async fn claude_api_models() -> Result<Vec<ModelInfo>, String> {
    claude::available_models().await
}

/// Settings → Local models → Connect: does the server answer, and with which models?
#[tauri::command]
async fn local_connect(provider: String, url: String) -> Result<local_chat::Connected, String> {
    local_chat::connect(&provider, &url).await
}

/// Stores the custom server's key for the address typed next to it; it is only
/// ever sent to that address.
#[tauri::command]
fn local_set_key(window: WebviewWindow, url: String, key: String) -> Result<(), String> {
    require_settings_window(&window)?;
    local_chat::set_custom_key(&url, &key)
}

#[tauri::command]
fn chat_reset(chat: State<Chat>) {
    chat.reset();
}

/// Copies a dropped file into the inbox and reports its name back.
#[tauri::command]
async fn ingest_file(path: String) -> Result<DroppedFile, String> {
    tauri::async_runtime::spawn_blocking(move || files::ingest(&path))
        .await.map_err(|error| error.to_string())?
}

#[cfg(windows)]
#[tauri::command]
async fn drag_shelf_file(app: AppHandle, path: String) -> Result<bool, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(files::drag_out(&path));
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

/// The island may only ask whether a key exists — never read it.
#[tauri::command]
fn secret_present(key: String) -> bool {
    secrets::present(&key)
}

/// Whether Claude can answer: an API key, or else the user's own Claude Code.
#[tauri::command]
fn claude_ready() -> bool {
    claude::ready()
}

/// Settings → Chat → Your AI subscriptions: each provider's switch and
/// whether its terminal tool is installed (looked up again on every call).
#[tauri::command]
fn subscription_status(shared: State<Shared>) -> Vec<cli_relay::Status> {
    let settings = shared.settings.lock().unwrap().clone();
    cli_relay::status(&settings)
}

/// A switch under "Your AI subscriptions" moved: saved, and both windows told.
#[tauri::command]
fn subscription_set(app: AppHandle, shared: State<Shared>, provider: String, on: bool) -> Vec<cli_relay::Status> {
    let settings = {
        let mut current = shared.settings.lock().unwrap();
        cli_relay::set(&mut current, &provider, on);
        current.clone()
    };
    if let Err(err) = settings::save(&settings) {
        log::line(format!("could not save settings: {err}"));
    }
    let status = cli_relay::status(&settings);
    let _ = app.emit("settings-changed", settings);
    status
}

fn require_settings_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == HUB_LABEL { Ok(()) } else { Err("Open Settings to make this change.".into()) }
}

#[tauri::command]
fn secret_set(window: WebviewWindow, app: AppHandle, key: String, value: String) -> Result<(), String> {
    require_settings_window(&window)?;
    // Bound to its server's address: only local_set_key may store it.
    if key == local_chat::CUSTOM_KEY {
        return Err("use local_set_key".into());
    }
    if key == "n8n-url" && !value.trim().is_empty() {
        integrations::n8n_base(&value)?;
    }
    let before = (key == "github-token").then(|| secrets::get(&key));
    secrets::write_from_settings(&key, &value)?;
    if key == claude::KEY {
        voice::sync(&app);
    }
    if let Some(before) = before {
        if secrets::get(&key) != before {
            integrations::github_token_changed(&app);
        }
    }
    if key == "gitea-token" || key == "gitea-url" {
        integrations::gitea_credentials_changed(&app);
    }
    if key == "n8n-api-key" || key == "n8n-url" {
        integrations::n8n_credentials_changed(&app);
    }
    let _ = app.emit("secrets-changed", &key);
    Ok(())
}

#[tauri::command]
fn secret_clear(window: WebviewWindow, app: AppHandle, key: String) -> Result<(), String> {
    require_settings_window(&window)?;
    let had = key == "github-token" && secrets::present(&key);
    secrets::write_from_settings(&key, "")?;
    if key == claude::KEY {
        voice::sync(&app);
    }
    if had {
        integrations::github_token_changed(&app);
    }
    if key == "gitea-token" || key == "gitea-url" {
        integrations::gitea_credentials_changed(&app);
    }
    if key == "n8n-api-key" || key == "n8n-url" {
        integrations::n8n_credentials_changed(&app);
    }
    let _ = app.emit("secrets-changed", &key);
    Ok(())
}

/// Opens the configured n8n instance — the URL lives in the Credential Manager.
#[tauri::command]
fn open_n8n() {
    if let Some(url) = secrets::get("n8n-url") {
        open_url(url);
    }
}

/// Refresh buttons in the integration cards.
#[tauri::command]
async fn refresh_integration(app: AppHandle, id: String) {
    integrations::poll_once(app, &id).await;
}

/// The GitHub card was opened: refetch its `section` ("pulse" or "activity")
/// if it is stale. The pollers still decline while the pill is off or paused.
#[tauri::command]
fn github_refresh(section: String) {
    integrations::github_refresh_if_stale(&section);
}

/// Lets the island write to the same log as the Rust side: an event as it is, other text as `ui.unknown`.
#[tauri::command]
fn log_line(message: String) {
    let message: String = message.chars().take(2048)
        .map(|c| if matches!(c, '\r' | '\n') { ' ' } else { c })
        .collect();
    log::line(log::ui_line(&message));
}

// ── Global shortcuts ──────────────────────────────────────────────────────────

/// How each global shortcut went: registered, taken by another app, and so on.
#[tauri::command]
fn shortcuts_status(app: AppHandle) -> shortcuts::Report {
    shortcuts::status(&app)
}

/// Settings is recording a new combination: let go of ours meanwhile, so the
/// keys reach the recorder instead of running an action. `false` takes them back.
#[tauri::command]
fn shortcuts_suspend(app: AppHandle, shared: State<Shared>, suspended: bool) {
    if suspended {
        shortcuts::suspend(&app);
    } else {
        let stored = shared.settings.lock().unwrap().shortcuts.clone();
        shortcuts::apply(&app, &stored);
    }
}

// ── Settings window ───────────────────────────────────────────────────────────

/// WebView2 allows exactly one browser environment per app, and its options are
/// fixed by whichever webview is created first. Every window must therefore ask
/// for the *same* arguments as the island (see `additionalBrowserArgs` in
/// tauri.conf.json) — a mismatch makes the second window come up blank, with no
/// error anywhere.
pub(crate) fn webview_browser_args() -> &'static str {
    const DEFAULT: &str = "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required";
    #[cfg(windows)]
    if platform::software_webview_rendering() {
        static SOFTWARE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        return SOFTWARE.get_or_init(|| format!("{DEFAULT} --disable-gpu"));
    }
    DEFAULT
}

/// In a dev build the pages are served by Vite, so the second window needs the
/// absolute dev URL; a bundled build resolves it inside the app bundle.
fn settings_page_url(app: &AppHandle) -> WebviewUrl {
    #[cfg(dev)]
    if let Some(mut base) = app.config().build.dev_url.clone() {
        base.set_path("/settings.html");
        return WebviewUrl::External(base);
    }
    let _ = app;
    WebviewUrl::App("settings.html".into())
}

/// The Nubo window (Flow dictation, the Notetaker and every setting of the
/// island), labelled "settings" since it grew out of the settings window.
pub const HUB_LABEL: &str = "settings";

/// The Nubo window is created hidden at launch and only ever shown and
/// hidden afterwards. A WebView2 window created later — on the main thread or
/// not — silently comes up blank in this app, so the window that works is the
/// one that exists before the island's webview does.
fn create_settings_window(app: &AppHandle) {
    let url = settings_page_url(app);
    match WebviewWindowBuilder::new(app, HUB_LABEL, url)
        .additional_browser_args(webview_browser_args())
        .title("Nubo")
        .inner_size(1100.0, 720.0)
        .min_inner_size(820.0, 560.0)
        .resizable(true)
        .visible(false)
        .center()
        .build()
    {
        Ok(win) => {
            let this = win.clone();
            win.on_window_event(move |event| match event {
                // Closing it must only hide it, or it could never be reopened.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = this.hide();
                    set_hub_shown(&this, false);
                    webview_memory::set_low(&this, true);
                }
                // Minimised (a 0×0 resize on Windows) or back from it.
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(true) => {
                    let on = this.is_visible().unwrap_or(false) && !this.is_minimized().unwrap_or(false);
                    set_hub_shown(&this, on);
                }
                _ => {}
            });
            webview_memory::set_low(&win, true); // created hidden
        }
        Err(err) => log::line(format!("Nubo window failed: {err}")),
    }
}

/// Whether the Nubo window is on screen (shown and not minimised). Its page
/// animates its canvases only then (hub/hero.ts): WebKitGTK can keep
/// `document.visibilityState` at "visible" for a hidden window, and its
/// animation loop then kept a core busy with the window closed (#792).
static HUB_SHOWN: AtomicBool = AtomicBool::new(false);

fn set_hub_shown(win: &tauri::WebviewWindow, shown: bool) {
    if HUB_SHOWN.swap(shown, Ordering::Relaxed) != shown {
        let _ = win.emit_to(HUB_LABEL, "hub-visible", shown);
    }
}

/// Whether the Nubo window is on screen, for what only it shows.
pub(crate) fn hub_is_shown() -> bool {
    HUB_SHOWN.load(Ordering::Relaxed)
}

/// The page asks once at load, in case it missed the event.
#[tauri::command]
fn hub_shown() -> bool {
    HUB_SHOWN.load(Ordering::Relaxed)
}

pub fn show_settings_window(app: &AppHandle) {
    show_hub(app, Some("general"));
}

/// Shows the Nubo window, on `page` when given ("dictation", "notes",
/// "settings", "general", "shortcuts"…).
pub fn show_hub(app: &AppHandle, page: Option<&str>) {
    let Some(win) = app.get_webview_window(HUB_LABEL) else {
        // Creating it at startup can fail on some machines (WebView2
        // 0x80070578, #775): try again now, on the main thread, where
        // window creation can't deadlock a command.
        log::line("Nubo window missing, creating it again");
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            create_settings_window(&handle);
            if let Some(win) = handle.get_webview_window(HUB_LABEL) {
                webview_memory::set_low(&win, false);
                let _ = win.show();
                let _ = win.set_focus();
                set_hub_shown(&win, true);
            }
        });
        return;
    };
    if let Some(page) = page {
        let _ = win.emit("hub-page", page.to_string());
    }
    webview_memory::set_low(&win, false);
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    set_hub_shown(&win, true);
}

/// The argument the login item starts Nubo with.
const AUTOSTART_ARG: &str = "--autostart";

/// Nubo started with the computer, not opened by the user: the window stays hidden.
pub fn launched_at_login() -> bool {
    std::env::args().any(|a| a == AUTOSTART_ARG)
}

#[tauri::command]
fn open_settings_window(app: AppHandle, page: Option<String>) {
    show_hub(&app, Some(page.as_deref().unwrap_or("general")));
}

#[tauri::command]
fn finish_tutorial(window: WebviewWindow, shared: State<Shared>) -> Result<(), String> {
    if window.label() != island::WINDOW_LABEL {
        return Err("Open the tutorial from Nubo's island.".into());
    }
    let mut current = shared.settings.lock().unwrap();
    if current.tutorial_pending == Some(false) {
        return Ok(());
    }
    let mut updated = current.clone();
    updated.tutorial_pending = Some(false);
    settings::save(&updated).map_err(|error| error.to_string())?;
    *current = updated;
    Ok(())
}

#[tauri::command]
fn replay_tutorial(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_settings_window(&window)?;
    let island = island::window(&app).ok_or("Nubo's island is unavailable.")?;
    island.emit("tutorial-replay", ()).map_err(|error| error.to_string())?;
    set_hub_shown(&window, false);
    let _ = window.hide();
    Ok(())
}

pub fn run() {
    log::record_panics();
    platform::prepare_environment();
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        if platform::software_webview_rendering() {
            for window in &mut context.config_mut().app.windows {
                if window.label == island::WINDOW_LABEL {
                    window.additional_browser_args = Some(webview_browser_args().to_owned());
                }
            }
            log::line("island webview: software rendering enabled for this installation");
        }
        context
    };
    let loaded = settings::load_at_launch();
    i18n::set_picked(&loaded.language);
    let gate = Arc::new(PollGate::new());

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // `nubo --shortcut <action>`: what a desktop's own keyboard
            // settings run where we can't listen for keys ourselves (Wayland).
            match shortcuts::from_args(&argv) {
                Some(action) => shortcuts::dispatch(app, action),
                // Opening Nubo again (its shortcut, the Start menu) shows its window.
                None => show_hub(app, None),
            }
        }))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![AUTOSTART_ARG])));
    // Where no global shortcut can work, the plugin isn't even started.
    if platform::global_shortcuts_blocked().is_none() {
        builder = builder.plugin(shortcuts::plugin());
    }

    builder
        .manage(Shared {
            settings: Mutex::new(loaded.clone()),
            gate: gate.clone(),
        })
        .manage(Pending::default())
        .manage(Chat::default())
        .manage(shortcuts::Registry::default())
        .manage(recap::load())
        .invoke_handler(tauri::generate_handler![
            boot,
            finish_tutorial,
            replay_tutorial,
            mail::mail_refresh,
            mail::mail_more,
            mail::mail_search,
            mail::mail_detail,
            mail::mail_open,
            mail::mail_act,
            mail::mail_triage,
            mail::mail_triage_set,
            mail::mail_journal_clear,
            mail::mail_undo,
            mail::mail_plan_show,
            mail::mail_plan_test,
            mail::mail_plan_pick_page,
            mail::mail_plan_open_page,
            mail::mail_plan_start,
            mail::mail_plan_cancel,
            save_settings,
            configuration::configuration_export,
            configuration::configuration_preview,
            configuration::configuration_import,
            configuration::configuration_restart,
            configuration::configuration_status,
            set_pill_outfit,
            set_system_languages,
            set_collapsed,
            set_island_rect,
            focus_window,
            reposition,
            island::set_island_placement,
            island::center_island,
            island::begin_island_move,
            island::cancel_island_move,
            fit_zoom,
            hub_shown,
            list_monitors,
            open_url,
            open_gitlab_url,
            open_gitea,
            open_gitea_url,
            open_in_vscode,
            open_session,
            session_window_choices,
            completion_in_foreground,
            select_session_window,
            launch::launch_session,
            launch::resume_session,
            session_alive,
            launch::pick_folder,
            launch::drop_into_session,
            open_claude_desktop,
            open_antigravity,
            open_codex_desktop,
            open_file_in_vscode,
            quit_app,
            hooks_status,
            agent_hooks_status,
            hooks_preview,
            hooks_apply,
            agent_hooks_list,
            agent_hooks_preview,
            agent_hooks_apply,
            status_line_preview,
            status_line_apply,
            codex_plan_usage,
            codex_turn_result,
            approval_decision,
            approval_answer,
            approval_ack,
            approval_decline,
            agy_approvals::agy_approvals_status,
            agy_approvals::agy_approvals_set_enabled,
            log_line,
            chat_send,
            chat_stop,
            chat_models,
            claude_api_models,
            local_connect,
            local_set_key,
            chat_reset,
            ingest_file,
            #[cfg(windows)]
            drag_shelf_file,
            secret_present,
            claude_ready,
            subscription_status,
            subscription_set,
            secret_set,
            secret_clear,
            refresh_integration,
            github_refresh,
            open_n8n,
            open_settings_window,
            set_paused,
            shortcuts_status,
            shortcuts_suspend,
            phone_link::phone_link_status,
            phone_link::phone_link_set_enabled,
            phone_link::phone_link_pairing,
            phone_link::phone_link_new_pairing,
            phone_link::phone_link_publish,
            phone_link::phone_link_publish_question,
            phone_link::phone_link_publish_prefs,
            phone_link::phone_answers_status,
            phone_link::phone_answers_set_enabled,
            phone_link::phone_diffs_status,
            phone_link::phone_diffs_set_enabled,
            phone_link::phone_link_send_diff,
            phone_link::phone_usage_status,
            phone_link::phone_usage_set_enabled,
            phone_link::phone_recap_status,
            phone_link::phone_recap_set_enabled,
            phone_link::phone_relay_status,
            phone_link::phone_relay_set,
            phone_link::phone_relay_set_access,
            phone_link::phone_link_publish_usage,
            phone_link::phone_link_publish_recap,
            phone_link::phone_services_status,
            phone_link::phone_services_set,
            phone_link::phone_link_publish_services,
            phone_link::phone_details_status,
            phone_link::phone_details_set_enabled,
            phone_link::phone_chat_status,
            phone_link::phone_chat_set_enabled,
            phone_link::phone_chat_set_models,
            recap::recap_history,
            recap::recap_prefs,
            recap::recap_set_enabled,
            recap::recap_set_hide_projects,
            recap::recap_set_notification_day,
            recap::recap_mark_shown,
            recap::recap_clear,
            recap::recap_save_png,
            recap::recap_reveal_saved,
            desktop::desktop_nubo_info,
            desktop::desktop_nubo_pick_up,
            desktop::desktop_nubo_carry,
            desktop::desktop_nubo_carry_end,
            desktop::desktop_nubo_drag_begin,
            desktop::desktop_nubo_drag_move,
            desktop::desktop_nubo_drag_end,
            desktop::desktop_nubo_fly_out,
            desktop::desktop_nubo_fly_home,
            desktop::desktop_nubo_set_asleep,
            sounds::custom_sounds,
            sounds::custom_sound,
            sounds::reveal_sounds_folder,
            sounds::reload_sounds,
            spotify::spotify_refresh,
            spotify::spotify_control,
            spotify::spotify_open,
            spotify::spotify_installed,
            spotify::spotify_level,
            lyrics::spotify_lyrics,
            snippets::snippets_load,
            snippets::snippets_save,
            snippets::snippet_copy,
            todo::todo_load,
            todo::todo_save,
            whatsapp::whatsapp_island,
            whatsapp::whatsapp_open,
            whatsapp::whatsapp_close,
            whatsapp::whatsapp_open_app,
            whatsapp::whatsapp_send,
            whatsapp::whatsapp_ignore,
            whatsapp::whatsapp_unignore,
            whatsapp::whatsapp_settings,
            whatsapp::whatsapp_set_options,
            whatsapp::whatsapp_save_gateway,
            whatsapp::whatsapp_test,
            whatsapp::whatsapp_install,
            flow::flow_status,
            flow::flow_set_prefs,
            flow::flow_history,
            flow::flow_delete,
            flow::flow_clear,
            flow::flow_stats,
            flow::flow_words,
            flow::flow_set_words,
            flow::flow_snippets,
            flow::flow_set_snippets,
            flow::flow_styles,
            flow::flow_set_styles,
            flow::flow_running_apps,
            flow::flow_copy,
            flow::flow_paste_again,
            flow::flow_models_download,
            flow::flow_models_remove,
            flow::pill_state,
            flow::pill_hot,
            flow::pill_hover,
            flow::pill_action,
            notes::notes_state,
            notes::notes_start,
            notes::notes_stop,
            notes::notes_rename,
            notes::notes_rename_speaker,
            notes::notes_toggle_todo,
            notes::notes_delete,
            notes::notes_summarize,
            notes::notes_retry,
            notes::notes_markdown,
            notes::notes_export,
            voice::voice_done,
            voice::voice_say_native,
            update::update_status,
            update::update_set_consent,
            update::update_check,
            update::update_shown,
            update::update_show,
            update::update_later,
            tray::tray_update_hint,
            update::update_dismiss,
            update::update_install,
            update::update_open_page,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let restored = configuration::apply_pending();
            // Recovery may also have restored old files without a pending import.
            // Reload after it even in that case, before starting any controller.
            let loaded = settings::load_at_launch();
            *app.state::<Shared>().settings.lock().unwrap() = loaded.clone();
            i18n::set_picked(&loaded.language);
            secrets::warm_up();
            power::watch(handle.clone());
            app.manage(phone_link::PhoneLink::new(handle.clone()));
            tray::build(&handle)?;
            // Before the island: see create_settings_window.
            create_settings_window(&handle);
            // Same rule for Nubo's desktop window and the dictation pill.
            desktop::setup(&handle);
            flow::setup(&handle);
            notes::setup(&handle);

            if let Some(win) = island::window(&handle) {
                // Where Tauri takes the drop itself (Linux), its paths are the
                // ones ingest_file may copy (files.rs).
                #[cfg(windows)]
                let events = win.clone();
                win.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                            files::allow_dropped(paths.iter().map(|p| p.to_string_lossy().to_string()));
                        }
                        #[cfg(windows)]
                        tauri::WindowEvent::ScaleFactorChanged { .. } => {
                            let _ = events.emit("screen-changed", ());
                        }
                        _ => {}
                    }
                });
                platform::make_non_activating(&win);
                #[cfg(windows)]
                {
                    platform::disable_island_frame(&win);
                    island::watch_webview_process(&win);
                    webview_drop::install(&handle);
                }
                island::apply_geometry(&handle, &loaded.screen, None);
                let _ = win.show();
            }
            gate.collapsed.store(false, Ordering::Relaxed);
            // Nothing drawn yet, so nothing takes the mouse until the page
            // reports the island's shape.
            if !platform::CURSOR_POLL {
                island::refresh_click_through(&handle, &gate);
            }
            gate.set_active(true);
            island::spawn_cursor_poll(handle.clone(), gate.clone());

            log::line(format!("--- Nubo {} started ---", env!("CARGO_PKG_VERSION")));
            hooks::ensure_hook_exe(&handle);
            // Before the relay: the sessions found before a restart come back first.
            session_window::keep_across_restarts(settings::local_dir().join("session-windows.json"));
            pipe::start(handle.clone());
            phone_link::start_if_enabled(&handle);
            integrations::start(handle.clone());
            mail::start(handle.clone());
            spotify::sync(&handle, &loaded.active_integrations);
            // WhatsApp (experimental): nothing runs unless it is turned on and its pill is active.
            whatsapp::start(&handle, &loaded.active_integrations);
            shortcuts::apply(&handle, &loaded.shortcuts);
            // New versions: nothing goes to GitHub until the user agrees (update.rs).
            update::start(handle.clone());
            if loaded.autostart && !platform::is_packaged() {
                // Login items written before 0.5 start Nubo without --autostart:
                // writing it again adds it, so the window stays hidden at login.
                let _ = handle.autolaunch().enable();
            }
            let open_window = flow::get(&handle).map(|f| f.store.lock().unwrap().prefs.open_at_launch).unwrap_or(true);
            if (open_window || restored) && !launched_at_login() {
                show_hub(&handle, None);
            }
            Ok(())
        })
        .build(context)
        .expect("error while building Nubo")
        .run(|app, event| {
            // Withdraw the phone link's announcement on the local network before the process ends.
            if let tauri::RunEvent::Exit = event {
                phone_link::stop_on_exit(app);
                notes::shutdown(app);
                recap::flush(app);
                pipe::flush_log();
                // GOWA started by Nubo stops with it; the conversations were only in memory.
                whatsapp::shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{allowed_settings, diff_file, is_forge_instance_url, island, replace_saved, Settings, HUB_LABEL};
    use serde_json::{json, Value};

    /// The settings (by their name in settings.json) that `window` gets to change, each tried on its own.
    fn changeable(window: &str) -> Vec<String> {
        let current = serde_json::to_value(Settings::default()).unwrap();
        current.as_object().unwrap().iter().filter_map(|(key, value)| {
            let other = match (key.as_str(), value) {
                ("notificationFilter", _) => json!("agents"),
                ("desktopNubo", _) => json!({ "onDesktop": true }),
                ("chatSubscriptions", _) => json!({ "anthropic": true }),
                ("shortcuts", _) => json!({ "openChat": { "keys": "Ctrl+Alt+K", "enabled": true } }),
                ("islandDock", _) => json!({ "edge": "left", "offset": 0.5 }),
                (_, Value::Bool(on)) => json!(!on),
                (_, Value::Number(n)) => json!(n.as_f64().unwrap() + 1.0),
                (_, Value::Array(_)) => json!(["other"]),
                (_, Value::Object(_)) => json!({ "other": "other" }),
                (_, Value::Null) => json!(true),
                _ => json!("other"),
            };
            let mut sent = current.clone();
            sent[key] = other.clone();
            let sent: Settings = serde_json::from_value(sent)
                .or_else(|_| {
                    let mut sent = current.clone();
                    sent[key] = json!(value.as_i64().unwrap_or_default() + 1);
                    serde_json::from_value(sent)
                })
                .unwrap_or_else(|err| panic!("{key}: {err}"));
            assert_ne!(serde_json::to_value(&sent).unwrap(), current, "{key} was not changed by the test");
            let kept = allowed_settings(window, &Settings::default(), sent).unwrap();
            (serde_json::to_value(kept).unwrap() != current).then(|| key.clone())
        }).collect()
    }

    #[test]
    fn each_window_changes_only_its_own_settings() {
        let mut island = changeable(island::WINDOW_LABEL);
        island.sort();
        assert_eq!(island, [
            "activeIntegrations", "autoCloseInterval", "chatModels", "chatProvider", "model",
            "notificationFilter", "notificationUnread", "soundEnabled", "soundVolume",
        ]);
        let hub = changeable(HUB_LABEL);
        assert!(hub.contains(&"language".to_string()) && hub.contains(&"shortcuts".to_string()));
        // These have a command of their own; what the Hub sends back never moves them.
        for owned in [
            "desktopNubo", "screen", "islandDock", "pillOutfits", "phoneLink", "phoneChat", "phoneDetails", "phoneAnswers",
            "phoneDiffs", "phoneUsage", "phoneRecap", "phoneServices", "phoneRelay", "phoneRelayUrl", "phoneChatModels",
            "agyApprovalsEnabled", "tutorialPending",
        ] {
            assert!(!hub.contains(&owned.to_string()), "{owned}");
        }
        assert!(allowed_settings("desktop", &Settings::default(), Settings::default()).is_err());
        let odd = Settings { notification_filter: "other".into(), ..Settings::default() };
        assert!(allowed_settings(island::WINDOW_LABEL, &Settings::default(), odd).is_err());
    }

    #[test]
    fn settings_that_could_not_be_written_are_not_applied() {
        let mut current = Settings::default();
        let next = Settings { sound_enabled: !current.sound_enabled, ..Settings::default() };
        let full = |_: &Settings| Err(std::io::Error::other("disk full"));
        assert_eq!(replace_saved(&mut current, next.clone(), full).unwrap_err(), "disk full");
        assert_eq!(current.sound_enabled, Settings::default().sound_enabled);
        replace_saved(&mut current, next.clone(), |written| {
            assert_eq!(written.sound_enabled, next.sound_enabled);
            Ok(())
        })
        .unwrap();
        assert_eq!(current.sound_enabled, next.sound_enabled);
    }

    #[test]
    fn forge_links_stay_on_the_configured_instance() {
        let instance = reqwest::Url::parse("https://git.example.com/team/").unwrap();
        assert!(is_forge_instance_url(
            &reqwest::Url::parse("https://git.example.com/team/me/project").unwrap(),
            &instance,
        ));
        assert!(!is_forge_instance_url(
            &reqwest::Url::parse("https://git.example.com/other/project").unwrap(),
            &instance,
        ));
        assert!(!is_forge_instance_url(
            &reqwest::Url::parse("https://evil.example/team/me/project").unwrap(),
            &instance,
        ));
    }

    #[test]
    fn only_an_existing_file_by_its_full_path_reaches_the_editor() {
        let dir = std::env::temp_dir().join(format!("nubo-diff-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("edited.ts");
        std::fs::write(&file, "x").unwrap();

        assert!(diff_file(&file.to_string_lossy()).is_some());
        // A folder, a missing file, a relative path or an option never pass.
        assert!(diff_file(&dir.to_string_lossy()).is_none());
        assert!(diff_file(&dir.join("missing.ts").to_string_lossy()).is_none());
        assert!(diff_file("edited.ts").is_none());
        assert!(diff_file("--help").is_none());
        assert!(diff_file("").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
