// Relay server for nubo-hook.
//
// Windows: the named pipe `\\.\pipe\nubo-<sid>`, one instance per connection.
// Linux: the Unix socket `$XDG_RUNTIME_DIR/nubo.sock`. Every hook event is
// forwarded to the island as a `hook` event. `PermissionRequest` keeps its
// connection open: it waits for the island's decision and writes it back on the
// same connection, which is how approving from the island works. Antigravity's
// `PreToolUse` (tagged `agy_pre_tool`) is the other one: it is answered `ask` at
// once, or `pending` and then the click when its command is put on the card
// (agy_pre_tool below, agy_approvals.rs).
//
// Claude Code is never blocked by us. Three things guarantee it:
//   * nubo-hook gives the connection 300 ms and exits cleanly if we are closed;
//   * we only wait for a human once the island has *confirmed* the card is on
//     screen, so a paused island or a webview that is not listening costs a few
//     hundred milliseconds, not two minutes;
//   * whatever happens we drop the connection 105 s after accepting it, and
//     the terminal takes over.
//
// The recap counts an Allow or Deny only once it has been written to the relay:
// a click that comes too late, or finds the relay gone, reached nobody.
//
// What we write back is the bare word `allow` or `deny` — or, when the request
// was Claude Code asking a question, `{"answers":{…}}` with what was picked on
// the island. Turning either into the documented hookSpecificOutput JSON is
// nubo-hook's job, so the wire format Claude Code expects lives in exactly
// one place.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
#[cfg(windows)]
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::{mpsc, Semaphore};

use crate::agy_approvals;
use crate::island::WINDOW_LABEL;
use crate::log;
use crate::session_window;

/// The whole of a permission request, counted from the moment its connection
/// is accepted: reading it, finding the session's window, the ack and the
/// click. nubo-hook's own 110 s start before it even connects, so this keeps a
/// few seconds between the two and Nubo always answers first.
const DECISION_DEADLINE: Duration = Duration::from_secs(105);
/// How long the island gets to say "the card is up". This is the whole of B4:
/// without it, an island that is paused, hidden behind a crashed webview or
/// simply not listening would leave Claude Code staring at a prompt nobody can
/// see for nearly two minutes.
const ACK_TIMEOUT: Duration = Duration::from_millis(800);
const MAX_PAYLOAD: usize = 1 << 20;
const FRAME_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CONNECTIONS: usize = 64;

/// What the island can say about a permission request.
pub enum Reply {
    /// The card is on screen and a human can act on it.
    Ack,
    /// A human clicked: `allow` or `deny`.
    Decision(String),
    /// Nobody can act on it — paused, or another request already holds the card. Why, in `DECLINE_REASONS`' words.
    Decline(&'static str),
}

/// Why the island lets a request go without a decision, as the log names it.
const DECLINE_REASONS: [&str; 6] = ["terminal_button", "settled", "paused", "unsupported", "codex_stale", "queue_full"];

/// One of `DECLINE_REASONS`, or `unknown`: the log never takes free text from a webview.
fn decline_reason(reason: Option<&str>) -> &'static str {
    reason.and_then(|reason| DECLINE_REASONS.iter().find(|known| **known == reason)).copied().unwrap_or("unknown")
}

/// How the wait for a permission ended. Only `Answered` writes anything back: the rest leave the question to the
/// terminal, and the log tells them apart.
#[derive(Debug, PartialEq)]
enum Outcome {
    /// A human clicked, or picked an answer.
    Answered(String),
    /// The island let it go without a decision, before or after the card came up.
    Released(&'static str),
    /// The card was up and nobody clicked in time.
    TimedOut,
    /// The island's end of the request went away.
    Closed,
    /// The card never said it was up.
    NoAck,
}

/// Permission requests the island has been told about.
#[derive(Default)]
pub struct Pending(pub Mutex<HashMap<String, mpsc::Sender<Reply>>>);

static COUNTER: AtomicU64 = AtomicU64::new(1);
static RELAY_ERROR: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

/// The tool hooks, which come by the thousand (most of the log when each had a
/// line): they are counted here and the log gets their sum.
const TOOL_HOOKS: [&str; 3] = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];
/// The longest a sum waits for the end of a turn before it is written anyway.
const TOOL_HOOKS_EVERY: Duration = Duration::from_secs(600);

#[derive(Default)]
struct ToolHooks {
    counts: [u32; 3],
    /// When the first hook of the sum not yet written was counted.
    since: Option<Instant>,
}

impl ToolHooks {
    /// The lines `event` adds to the log. A tool hook is only counted; the sum
    /// goes out before the event that ends a turn (or the session), or with the
    /// hook that finds it ten minutes old. Every other event keeps its line.
    fn lines(&mut self, event: &str, now: Instant) -> Vec<String> {
        let mut lines = Vec::new();
        if let Some(at) = TOOL_HOOKS.iter().position(|tool| *tool == event) {
            self.counts[at] = self.counts[at].saturating_add(1);
            let since = *self.since.get_or_insert(now);
            if now.saturating_duration_since(since) >= TOOL_HOOKS_EVERY {
                lines.extend(self.take());
            }
            return lines;
        }
        if matches!(event, "Stop" | "StopFailure" | "SessionEnd") {
            lines.extend(self.take());
        }
        lines.push(format!("hook {event}"));
        lines
    }

    /// `hooks: PreToolUse=N PostToolUse=M PostToolUseFailure=K`, all three
    /// always, and only when something was counted.
    fn take(&mut self) -> Option<String> {
        let counts = std::mem::take(self).counts;
        (counts != [0; 3]).then(|| format!(
            "hooks: {}={} {}={} {}={}",
            TOOL_HOOKS[0], counts[0], TOOL_HOOKS[1], counts[1], TOOL_HOOKS[2], counts[2],
        ))
    }
}

static TOOL_HOOK_SUMS: Mutex<ToolHooks> = Mutex::new(ToolHooks { counts: [0; 3], since: None });

fn log_hook(event: &str) {
    let lines = TOOL_HOOK_SUMS.lock().unwrap_or_else(|e| e.into_inner()).lines(event, Instant::now());
    for line in lines {
        log::line(line);
    }
}

/// Writes the tool hooks counted since the last sum; called as Nubo quits.
pub fn flush_log() {
    let line = TOOL_HOOK_SUMS.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(line) = line {
        log::line(line);
    }
}

/// Last error encountered while opening the hook relay pipe/socket, if any.
pub fn relay_error() -> Option<String> {
    RELAY_ERROR.lock().unwrap().clone()
}

fn set_relay_error(app: &AppHandle, err: Option<String>) {
    *RELAY_ERROR.lock().unwrap() = err.clone();
    let _ = app.emit("pipe-error", err);
}

/// `\\.\pipe\nubo-<sid>` — must match nubo-hook's `pipe_path()` exactly.
#[cfg(windows)]
pub fn pipe_name() -> String {
    let key = crate::platform::current_user_sid()
        .unwrap_or_else(|| std::env::var("USERNAME").unwrap_or_else(|_| "user".into()));
    format!(r"\\.\pipe\nubo-{key}")
}

#[cfg(windows)]
pub fn start(app: AppHandle) {
    use std::os::windows::io::AsRawHandle;

    tauri::async_runtime::spawn(async move {
        let name = pipe_name();
        // first_pipe_instance also means we refuse to join a pipe somebody else
        // already owns under our name, rather than serving on top of it.
        let mut server = match crate::platform::create_private_pipe(&name, true) {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("cannot open the relay pipe: {err}");
                log::line(&msg);
                set_relay_error(&app, Some(msg));
                return;
            }
        };
        set_relay_error(&app, None);
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            if server.connect().await.is_err() {
                // A failed instance never connects again (#853): listen on a fresh one.
                if let Ok(fresh) = crate::platform::create_private_pipe(&name, false) {
                    server = fresh;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            }
            // Hand the connected instance to a task and listen on a fresh one.
            let next = match crate::platform::create_private_pipe(&name, false) {
                Ok(s) => s,
                Err(err) => {
                    let msg = format!("cannot reopen the relay pipe: {err}");
                    log::line(&msg);
                    set_relay_error(&app, Some(msg));
                    return;
                }
            };
            let connected = std::mem::replace(&mut server, next);
            // Refuse clients that do not run under our own user SID (Linux/macOS parity).
            if !crate::platform::pipe_client_is_same_user(connected.as_raw_handle()) {
                log::line("refused a relay connection from another user");
                continue;
            }
            let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _slot = slot;
                handle(app, connected).await;
            });
        }
    });
}

#[cfg(target_os = "linux")]
pub fn start(app: AppHandle) {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    tauri::async_runtime::spawn(async move {
        let Some(path) = crate::platform::relay_socket_path() else {
            let msg = "no private runtime directory ($XDG_RUNTIME_DIR) — Claude Code hooks are inactive".to_string();
            log::line(&msg);
            set_relay_error(&app, Some(msg));
            return;
        };
        // A socket file left behind by a crash answers nothing and can go. One
        // that answers belongs to a Nubo that is still running: like
        // first_pipe_instance on Windows, we refuse to serve on top of it.
        if path.exists() {
            if std::os::unix::net::UnixStream::connect(&path).is_ok() {
                let msg = "another Nubo already serves the relay socket".to_string();
                log::line(&msg);
                set_relay_error(&app, Some(msg));
                return;
            }
            let _ = std::fs::remove_file(&path);
        }
        let listener = match UnixListener::bind(&path) {
            Ok(l) => l,
            Err(err) => {
                let msg = format!("cannot open the relay socket: {err}");
                log::line(&msg);
                set_relay_error(&app, Some(msg));
                return;
            }
        };
        set_relay_error(&app, None);
        // The runtime directory is already 0700; this is belt and braces.
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        let uid = unsafe { libc::getuid() };
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            let stream = match listener.accept().await {
                Ok((stream, _)) => stream,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            };
            // Only the relay run by our own user may drive the island.
            if !matches!(stream.peer_cred(), Ok(c) if c.uid() == uid) {
                log::line("refused a relay connection from another user");
                continue;
            }
            let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _slot = slot;
                handle(app, stream).await;
            });
        }
    });
}

/// One accepted relay connection, whatever carries it.
trait Relay: AsyncRead + AsyncWrite + Unpin {
    /// Ends the conversation once everything has been written.
    fn finish(&mut self) {}
    /// The relay process on the other end, where the OS says.
    fn client_pid(&self) -> Option<u32> {
        None
    }
}

#[cfg(windows)]
impl Relay for NamedPipeServer {
    fn finish(&mut self) {
        let _ = self.disconnect();
    }
    fn client_pid(&self) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        crate::platform::pipe_client_pid(self.as_raw_handle())
    }
}

/// Dropping the stream closes it; the relay reads up to our newline first.
#[cfg(target_os = "linux")]
impl Relay for tokio::net::UnixStream {
    /// SO_PEERCRED: the process that connected, as the kernel saw it.
    fn client_pid(&self) -> Option<u32> {
        let pid = self.peer_cred().ok()?.pid()?;
        u32::try_from(pid).ok().filter(|pid| *pid > 1)
    }
}

async fn read_frame(pipe: &mut (impl AsyncRead + Unpin)) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = pipe.read(&mut chunk).await.ok()?;
        if n == 0 {
            return Some(buf);
        }
        let newline = chunk[..n].iter().position(|&b| b == b'\n');
        let end = newline.unwrap_or(n);
        if buf.len() + end > MAX_PAYLOAD {
            return None;
        }
        buf.extend_from_slice(&chunk[..end]);
        if newline.is_some() {
            return Some(buf);
        }
    }
}

async fn handle(app: AppHandle, mut pipe: impl Relay) {
    // The connection was accepted just now: every wait below ends by this.
    let deadline = tokio::time::Instant::now() + DECISION_DEADLINE;
    let Ok(Some(line)) = tokio::time::timeout(FRAME_TIMEOUT, read_frame(&mut pipe)).await else { return };
    let Ok(mut payload) = serde_json::from_slice::<Value>(&line) else { return };
    if !payload.is_object() {
        return;
    }

    let event = payload
        .get("hook_event_name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if payload["nubo_agent"] == "codex" {
        let (original, ignored) = tokio::task::spawn_blocking(move || {
            let ignored = crate::codex_plan::ignore_hook(&payload);
            (payload, ignored)
        }).await.unwrap_or((Value::Null, true));
        payload = original;
        if ignored {
            pipe.finish();
            return;
        }
    }

    payload = note_session_window(pipe.client_pid(), payload, &event).await;
    if payload.is_null() { return; }
    crate::herdr::observe(&payload, &event);

    if !answers_back(&event, &payload) {
        // Nothing goes back, and the relay's window has been looked for: it is
        // let go before the disk work (the recap, the log), which the agent would
        // otherwise wait for on every tool. The island hears first, so events
        // still reach it in the order the agent sent them.
        let _ = app.emit_to(WINDOW_LABEL, "hook", &payload);
        pipe.finish();
        drop(pipe);
        // Counts for the weekly recap — never the command, path or prompt itself.
        crate::recap::observe(&app, &payload);
        // The status line relay calls in with every Claude Code update: not log-worthy.
        if event != "StatusLine" {
            log_hook(&event);
        }
        return;
    }

    crate::recap::observe(&app, &payload);
    if is_agy_pre_tool(&event, &payload) {
        agy_pre_tool(app, pipe, payload).await;
        return;
    }

    let id = format!("{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed));
    let (tx, mut rx) = mpsc::channel::<Reply>(4);
    {
        let pending = app.state::<Pending>();
        pending.0.lock().unwrap().insert(id.clone(), tx);
    }
    crate::recap::note_request(&app, &id, &payload);
    payload["request_id"] = json!(id);
    log::line(format!("hook PermissionRequest id={id}"));
    let _ = app.emit_to(WINDOW_LABEL, "hook", payload);

    // Answered in the terminal (or the app) instead: Claude Code ends the relay,
    // its end of the connection closes, and the island must drop the card at
    // once rather than keep offering a question that is already settled.
    let decision = tokio::select! {
        outcome = wait_for_decision(&id, &mut rx, deadline) => match outcome {
            Outcome::Answered(d) => Some(d),
            _ => None,
        },
        () = client_gone(&mut pipe) => {
            log::event("permission", log::Level::Ok, "answered_elsewhere", &[("id", &id)]);
            crate::recap::forget_request(&app, &id);
            None
        }
    };
    app.state::<Pending>().0.lock().unwrap().remove(&id);

    // No decision: say nothing at all. nubo-hook then writes nothing to stdout
    // and Claude Code asks in the terminal, exactly as if Nubo were closed.
    // The island is told, so a card that came up late (or is still up after the
    // long wait) goes instead of holding the view with nobody to answer (#857).
    match decision {
        Some(d) => {
            if !deliver(&mut pipe, &id, &d, |word| crate::recap::record_decision(&app, &id, word)).await {
                crate::recap::forget_request(&app, &id);
            }
        }
        None => {
            let _ = app.emit_to(WINDOW_LABEL, "approval-expired", &id);
        }
    }
    pipe.finish();
}

/// Antigravity is about to run a tool and its relay waits for a line. The island always
/// gets the event, as for any agent. Then, when Approve commands from the notch is on and
/// none of Antigravity's rules covers the command, the card comes up as a permission
/// request: once the island says it is on screen the relay is told `pending` (it then
/// waits for the click instead of a few seconds), and Allow, Deny or Reply in terminal
/// (`ask`) follow. Anything else — no card, no ack, no click in time — is `ask`, and
/// Antigravity shows its own prompt. The same flow as the Mac's processAgyApproval.
async fn agy_pre_tool(app: AppHandle, mut pipe: impl Relay, payload: Value) {
    let enabled = app.state::<crate::Shared>().settings.lock().unwrap().agy_approvals_enabled;
    let gate = agy_approvals::gate(&payload, enabled, &crate::platform::home_dir());
    log::line("hook PreToolUse");
    let _ = app.emit_to(WINDOW_LABEL, "hook", payload.clone());
    let Some(gate) = gate else {
        reply_line(&mut pipe, "ask").await;
        pipe.finish();
        return;
    };

    let id = format!("{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed));
    let (tx, mut rx) = mpsc::channel::<Reply>(4);
    app.state::<Pending>().0.lock().unwrap().insert(id.clone(), tx);
    crate::recap::note_request(&app, &id, &payload);
    let mut card = payload;
    card["hook_event_name"] = json!("PermissionRequest");
    card["request_id"] = json!(id);
    card["tool_input"]["command"] = json!(gate.command);
    log::line(format!("hook Antigravity command waits for the island id={id}"));
    let _ = app.emit_to(WINDOW_LABEL, "hook", card);

    // The relay hung up (Antigravity stopped waiting, or the turn was cancelled): the
    // card goes, nothing is written.
    let first = tokio::select! {
        r = tokio::time::timeout(ACK_TIMEOUT, rx.recv()) => r.ok().flatten(),
        () = client_gone(&mut pipe) => {
            agy_settled(&app, &id);
            return;
        }
    };
    let decision = match first {
        Some(Reply::Ack) => {
            reply_line(&mut pipe, "pending").await;
            tokio::select! {
                r = past_acks(&mut rx, tokio::time::Instant::now() + gate.wait) => match r {
                    Ok(Some(Reply::Decision(d))) => Some(d),
                    Ok(Some(_)) | Ok(None) => None,
                    Err(_) => {
                        log::event("permission", log::Level::Warn, "timed_out", &[("id", &id), ("agent", &"antigravity")]);
                        None
                    }
                },
                () = client_gone(&mut pipe) => {
                    agy_settled(&app, &id);
                    return;
                }
            }
        }
        // A click that beats the ack is still a click.
        Some(Reply::Decision(d)) => Some(d),
        Some(Reply::Decline(_)) | None => None,
    };
    app.state::<Pending>().0.lock().unwrap().remove(&id);
    // Only a click on Allow or Deny is a decision; `ask` hands the command back to
    // Antigravity's own prompt, where its Always allow lives.
    let word = match decision.as_deref() {
        Some("allow") => "allow",
        Some("deny") => "deny",
        _ => "ask",
    };
    log::line(format!("hook id={id} answered {word}"));
    if word == "ask" {
        crate::recap::forget_request(&app, &id);
        let _ = app.emit_to(WINDOW_LABEL, "approval-expired", &id);
        reply_line(&mut pipe, word).await;
    } else if !deliver(&mut pipe, &id, word, |w| crate::recap::record_decision(&app, &id, w)).await {
        crate::recap::forget_request(&app, &id);
    }
    pipe.finish();
}

/// Antigravity's PreToolUse: its relay waits for one line (agy_approvals.rs).
fn is_agy_pre_tool(event: &str, payload: &Value) -> bool {
    event == "PreToolUse" && payload.get("nubo_kind").and_then(Value::as_str) == Some(agy_approvals::KIND)
}

/// Whether the relay waits for a word back: a permission request, or
/// Antigravity's PreToolUse. Every other relay is let go once its window is looked for.
fn answers_back(event: &str, payload: &Value) -> bool {
    event == "PermissionRequest" || is_agy_pre_tool(event, payload)
}

/// The relay left before an answer: forget the request, take the card down.
fn agy_settled(app: &AppHandle, id: &str) {
    log::event("permission", log::Level::Ok, "answered_elsewhere", &[("id", &id), ("agent", &"antigravity")]);
    app.state::<Pending>().0.lock().unwrap().remove(id);
    crate::recap::forget_request(app, id);
    let _ = app.emit_to(WINDOW_LABEL, "approval-expired", id);
}

async fn reply_line(pipe: &mut impl Relay, word: &str) {
    let _ = pipe.write_all(format!("{word}\n").as_bytes()).await;
    let _ = pipe.flush().await;
}

/// Writes the island's answer to the relay, one line. `record` hears an Allow
/// or Deny only once it has been written (the recap's count), never a
/// question's answers; a write that fails is logged and counts for nothing.
async fn deliver(pipe: &mut (impl AsyncWrite + Unpin), id: &str, decision: &str, record: impl FnOnce(&str)) -> bool {
    let written = pipe.write_all(format!("{decision}\n").as_bytes()).await.is_ok() && pipe.flush().await.is_ok();
    if !written {
        log::line(format!("hook id={id} answer not delivered — the relay had gone"));
        return false;
    }
    if let word @ ("allow" | "deny") = decision {
        record(word);
    }
    true
}

/// Resolves once the relay has gone (end of stream or a broken pipe). It sends
/// nothing after its one line, so any read result means it is done.
async fn client_gone(pipe: &mut impl Relay) {
    let mut probe = [0u8; 64];
    loop {
        match pipe.read(&mut probe).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
    }
}

/// Finds, once per session, the window it runs in — see session_window.rs.
///
/// Only while the session is unknown, so the process snapshot is not taken on
/// every event. The relay must still be running for its parents to be found:
/// a permission request always is (it waits for us), a quick event may already
/// have exited, and then a later event of the session tries again — less often
/// each time, for a session whose window cannot be found. A console window in
/// the payload does not skip that wait: the relay adds one to nearly every
/// event, and the snapshot is taken all the same. The snapshot is taken off the
/// async threads. Gives the payload back (null if that failed).
async fn note_session_window(client: Option<u32>, payload: Value, event: &str) -> Value {
    let due = event != "SessionEnd"
        // A completion card can still be waiting for "Open terminal". Retain
        // its bounded association; focusing verifies the window still exists.
        && payload.get("session_id").and_then(Value::as_str).is_some_and(|session| {
            session_window::valid_session(session) && !window_known(session, &payload)
                && (event == "PermissionRequest" || session_window::may_look(session, Instant::now()))
        });
    if !due { return payload; }
    tokio::task::spawn_blocking(move || {
        look_for_session_window(client, &payload);
        payload
    }).await.unwrap_or(Value::Null)
}

fn runs_in_warp(payload: &Value) -> bool {
    cfg!(windows) && payload["term_program"].as_str()
        .is_some_and(|term| term.eq_ignore_ascii_case("WarpTerminal"))
}

fn window_known(session: &str, payload: &Value) -> bool {
    session_window::known(session) && (!runs_in_warp(payload) || session_window::is_warp(session))
}

fn look_for_session_window(client: Option<u32>, payload: &Value) {
    let Some(session) = payload.get("session_id").and_then(Value::as_str) else { return };
    let warp = runs_in_warp(payload);
    #[cfg(not(windows))]
    let ancestors = client.map(crate::platform::process_ancestors).unwrap_or_default();
    #[cfg(windows)]
    let console = crate::platform::session_console_window(payload);
    #[cfg(windows)]
    let (ancestors, mut owners, warp) = crate::platform::relay_window_context(
        client, warp || session_window::is_warp(session),
    );
    #[cfg(windows)]
    if let Some((_, pid)) = console { owners = vec![pid]; }
    #[cfg(not(windows))]
    let owners = crate::platform::window_owners(&ancestors);
    if warp || !ancestors.is_empty() || !owners.is_empty() {
        // Only what changed: the same answer again is not worth a line.
        #[cfg(windows)]
        if session_window::differs(session, &owners, warp, console.is_some()) {
            log::line(format!("session window: session={session} owners={owners:?} console={} warp={warp}", console.is_some()));
        }
        session_window::remember(session, owners, warp);
        #[cfg(windows)]
        if let Some(window) = console { session_window::remember_window(session, window); }
    }
    session_window::looked(session, session_window::known(session), Instant::now());
}

/// Two waits: a short one for "the card is up", then the long one for a human,
/// both over by `deadline`.
async fn wait_for_decision(id: &str, rx: &mut mpsc::Receiver<Reply>, deadline: tokio::time::Instant) -> Outcome {
    let ack_by = (tokio::time::Instant::now() + ACK_TIMEOUT).min(deadline);
    match tokio::time::timeout_at(ack_by, rx.recv()).await {
        Ok(Some(Reply::Ack)) => {}
        // A click that beats the ack is still a click.
        Ok(Some(Reply::Decision(d))) => {
            log::line(format!("hook id={id} answered {}", loggable(&d)));
            return Outcome::Answered(d);
        }
        Ok(Some(Reply::Decline(reason))) => {
            log::event("permission", log::Level::Ok, "not_shown", &[("id", &id), ("reason", &reason)]);
            return Outcome::Released(reason);
        }
        Ok(None) => {
            log::event("permission", log::Level::Warn, "closed", &[("id", &id), ("stage", &"before_ack")]);
            return Outcome::Closed;
        }
        Err(_) => {
            log::event("permission", log::Level::Warn, "no_ack", &[("id", &id)]);
            return Outcome::NoAck;
        }
    }

    match past_acks(rx, deadline).await {
        Ok(Some(Reply::Decision(d))) => {
            log::line(format!("hook id={id} answered {}", loggable(&d)));
            Outcome::Answered(d)
        }
        Ok(Some(Reply::Decline(reason))) => {
            log::event("permission", log::Level::Ok, "released", &[("id", &id), ("reason", &reason)]);
            Outcome::Released(reason)
        }
        // `past_acks` never gives back an ack.
        Ok(Some(Reply::Ack) | None) => {
            log::event("permission", log::Level::Warn, "closed", &[("id", &id), ("stage", &"waiting")]);
            Outcome::Closed
        }
        Err(_) => {
            log::event("permission", log::Level::Warn, "timed_out", &[("id", &id)]);
            Outcome::TimedOut
        }
    }
}

/// The next reply that is not an ack, by `deadline`. The island acks again when the same request reaches it twice
/// (hooks.ts): that neither ends the wait nor makes it longer.
async fn past_acks(rx: &mut mpsc::Receiver<Reply>, deadline: tokio::time::Instant) -> Result<Option<Reply>, tokio::time::error::Elapsed> {
    tokio::time::timeout_at(deadline, async {
        loop {
            match rx.recv().await {
                Some(Reply::Ack) => {}
                other => return other,
            }
        }
    })
    .await
}

/// The log says a question was answered, never with what.
fn loggable(decision: &str) -> &str {
    if decision.starts_with('{') { "a question" } else { decision }
}

fn send(app: &AppHandle, request_id: &str, reply: Reply, keep: bool) {
    let sender = {
        let pending = app.state::<Pending>();
        let mut map = pending.0.lock().unwrap();
        if keep { map.get(request_id).cloned() } else { map.remove(request_id) }
    };
    match sender {
        Some(tx) => {
            let _ = tx.try_send(reply);
        }
        None => log::line(format!("reply for id={request_id} — no pending request")),
    }
}

/// The island has the card on screen; the long wait may begin.
pub fn acknowledge(app: &AppHandle, request_id: &str) {
    send(app, request_id, Reply::Ack, true);
}

/// Nobody can act on this one — paused, or another card already holds the view. `reason` is the island's word for
/// why; one the log does not know is `unknown`.
pub fn decline(app: &AppHandle, request_id: &str, reason: Option<&str>) {
    let reason = decline_reason(reason);
    log::event("permission", log::Level::Ok, "decline", &[("id", &request_id), ("reason", &reason)]);
    send(app, request_id, Reply::Decline(reason), false);
}

/// Called by the island's Allow / Deny buttons. Only ever a bare word: turning
/// it into Claude Code's JSON is nubo-hook's job.
pub fn answer(app: &AppHandle, request_id: &str, decision: &str) {
    let word = match decision {
        "allow" | "always" => "allow",
        _ => "deny",
    };
    log::line(format!("decision id={request_id} {word}"));
    send(app, request_id, Reply::Decision(word.to_string()), false);
}

/// Called when an option is picked for a question Claude Code asked. `answers`
/// maps each question's text to the chosen label, which is the shape
/// AskUserQuestion takes them in.
pub fn answer_question(app: &AppHandle, request_id: &str, answers: &HashMap<String, serde_json::Value>) {
    log::line(format!("decision id={request_id} answered a question"));
    // One line: the relay reads up to the first newline.
    let line = json!({ "answers": answers }).to_string();
    send(app, request_id, Reply::Decision(line), false);
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Relay for tokio::io::DuplexStream {}

    fn block_on<T>(f: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    /// What `wait_for_decision` answers to `replies` (each sent after its delay, in ms, counted from the one
    /// before) and how long it took, on a
    /// simulated clock. `close` drops the channel after the last one; otherwise it stays open and silent.
    fn decide(replies: Vec<(u64, Reply)>, close: bool) -> (Outcome, Duration) {
        decide_after(0, replies, close)
    }

    /// The same, when the wait starts `preamble` ms after the connection was accepted (reading the event, finding
    /// the session's window): the time taken, and the replies' delays, count from the accept.
    fn decide_after(preamble: u64, replies: Vec<(u64, Reply)>, close: bool) -> (Outcome, Duration) {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
        runtime.block_on(async {
            let accepted = tokio::time::Instant::now();
            let deadline = accepted + DECISION_DEADLINE;
            let (tx, mut rx) = mpsc::channel(4);
            let sender = async move {
                for (after, reply) in replies {
                    tokio::time::sleep(Duration::from_millis(after)).await;
                    let _ = tx.send(reply).await;
                }
                if !close { std::future::pending::<()>().await; }
                drop(tx);
                std::future::pending::<()>().await;
            };
            let waiting = async {
                tokio::time::sleep(Duration::from_millis(preamble)).await;
                wait_for_decision("test", &mut rx, deadline).await
            };
            tokio::select! {
                answer = waiting => (answer, accepted.elapsed()),
                _ = sender => unreachable!(),
            }
        })
    }

    fn answered(word: &str) -> Outcome {
        Outcome::Answered(word.into())
    }

    // The times are written out, not taken from the constants: changing one has to be on purpose.
    // The simulated clock counts in milliseconds, so a timeout may land one past.
    fn about(took: Duration, ms: u64) -> bool {
        (ms..=ms + 2).contains(&(took.as_millis() as u64))
    }

    #[test]
    fn a_card_that_never_comes_up_leaves_the_question_to_the_terminal() {
        let (answer, took) = decide(vec![], false);
        assert_eq!(answer, Outcome::NoAck);
        assert!(about(took, 800), "{took:?}");
    }

    #[test]
    fn nobody_clicking_leaves_the_question_to_the_terminal() {
        let (answer, took) = decide(vec![(100, Reply::Ack)], false);
        assert_eq!(answer, Outcome::TimedOut, "Nubo never answers by itself");
        assert!(about(took, 105_000), "{took:?}");
    }

    #[test]
    fn a_click_counts_before_or_after_the_card_says_it_is_up() {
        assert_eq!(decide(vec![(10, Reply::Decision("allow".into()))], false).0, answered("allow"));
        let late = vec![(10, Reply::Ack), (104_000, Reply::Decision("deny".into()))];
        assert_eq!(decide(late, false).0, answered("deny"));
    }

    /// nubo-hook stops waiting 110 s after it starts, which is before Nubo accepts its connection. Whatever happens
    /// between the accept and the card (reading the event, a slow process snapshot for the session's window), Nubo's
    /// own end comes at 105 s from the accept, a few seconds before the hook's.
    #[test]
    fn the_wait_ends_105_s_after_the_accept_whatever_came_before_the_card() {
        for preamble in [0, 800, 3_000, 10_000] {
            let (answer, took) = decide_after(preamble, vec![(preamble + 100, Reply::Ack)], false);
            assert_eq!(answer, Outcome::TimedOut);
            assert!(about(took, 105_000), "preamble {preamble} ms: {took:?}");
            assert!(took < Duration::from_secs(106));
        }
        // A click in the last seconds before the hook gives up (at 105.5 s) is not taken: it could no longer reach
        // Claude Code.
        let (answer, took) = decide_after(3_000, vec![(3_100, Reply::Ack), (102_400, Reply::Decision("allow".into()))], false);
        assert_eq!(answer, Outcome::TimedOut);
        assert!(about(took, 105_000), "{took:?}");
        // With 3 s before the card, a click at 104.9 s still counts.
        let (answer, took) = decide_after(3_000, vec![(3_100, Reply::Ack), (101_800, Reply::Decision("allow".into()))], false);
        assert_eq!(answer, answered("allow"));
        assert!(about(took, 104_900), "{took:?}");
    }

    #[test]
    fn the_ack_wait_never_runs_past_the_deadline() {
        // The card's 800 ms for "it is up" would end at 105.3 s: it ends at 105 s instead.
        let (answer, took) = decide_after(104_500, vec![], false);
        assert_eq!(answer, Outcome::NoAck);
        assert!(about(took, 105_000), "{took:?}");
        // Already past it: nothing more is waited for.
        let (answer, took) = decide_after(106_000, vec![], false);
        assert_eq!(answer, Outcome::NoAck);
        assert!(about(took, 106_000), "{took:?}");
    }

    /// The recap counts an Allow or Deny only once it has been written to the relay.
    #[test]
    fn only_an_answer_written_to_the_relay_counts_for_the_recap() {
        block_on(async {
            let mut counted = Vec::new();
            let (mut ours, mut theirs) = tokio::io::duplex(64);
            assert!(deliver(&mut ours, "t1", "allow", |w| counted.push(w.to_string())).await);
            let mut got = [0u8; 6];
            theirs.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"allow\n");
            assert!(deliver(&mut ours, "t2", "deny", |w| counted.push(w.to_string())).await);
            // A question's answers reach the relay but are no Allow / Deny.
            assert!(deliver(&mut ours, "t3", r#"{"answers":{"Which?":"A"}}"#, |w| counted.push(w.to_string())).await);
            assert_eq!(counted, ["allow", "deny"]);

            // The relay had gone (the hook gave up, or the prompt was answered in the terminal): nothing counted.
            let (mut ours, theirs) = tokio::io::duplex(64);
            drop(theirs);
            assert!(!deliver(&mut ours, "t4", "allow", |w| counted.push(w.to_string())).await);
            assert_eq!(counted, ["allow", "deny"]);
        });
    }

    #[test]
    fn a_declined_or_withdrawn_card_leaves_the_question_to_the_terminal_at_once() {
        let (answer, took) = decide(vec![(10, Reply::Decline("paused"))], false);
        assert_eq!(answer, Outcome::Released("paused"));
        assert!(about(took, 10), "{took:?}");
        let (answer, took) = decide(vec![(10, Reply::Ack), (500, Reply::Decline("terminal_button"))], false);
        assert_eq!(answer, Outcome::Released("terminal_button"));
        assert!(about(took, 510), "{took:?}");
    }

    #[test]
    fn an_ack_that_comes_too_late_does_not_start_the_long_wait() {
        let late = vec![(900, Reply::Ack), (100, Reply::Decision("allow".into()))];
        let (answer, took) = decide(late, false);
        assert_eq!(answer, Outcome::NoAck, "the terminal already has the question");
        assert!(about(took, 800), "{took:?}");
    }

    /// With one deadline from the accept (N-24), the ack does not start a new wait of its own.
    #[test]
    fn the_long_wait_ends_at_the_deadline_not_108_s_after_the_ack() {
        let just_in_time = vec![(100, Reply::Ack), (104_800, Reply::Decision("allow".into()))];
        assert_eq!(decide(just_in_time, false).0, answered("allow"));
        let too_late = vec![(100, Reply::Ack), (105_000, Reply::Decision("allow".into()))];
        let (answer, took) = decide(too_late, false);
        assert_eq!(answer, Outcome::TimedOut, "a click after the wait never reaches Claude Code");
        assert!(about(took, 105_000), "{took:?}");
    }

    #[test]
    fn a_second_ack_neither_releases_the_request_nor_restarts_the_wait() {
        let twice = vec![(10, Reply::Ack), (1_000, Reply::Ack), (1_000, Reply::Decision("allow".into()))];
        assert_eq!(decide(twice, false).0, answered("allow"));
        let (answer, took) = decide(vec![(10, Reply::Ack), (50_000, Reply::Ack)], false);
        assert_eq!(answer, Outcome::TimedOut);
        assert!(about(took, 105_000), "{took:?}");
    }

    #[test]
    fn an_answered_question_goes_back_word_for_word() {
        let line = r#"{"answers":{"Which one?":"B"}}"#;
        let replies = vec![(10, Reply::Ack), (2_000, Reply::Decision(line.into()))];
        assert_eq!(decide(replies, false).0, answered(line));
        assert_eq!(loggable(line), "a question", "the log never says what was picked");
    }

    #[test]
    fn a_closed_channel_leaves_the_question_to_the_terminal_at_once() {
        for replies in [vec![], vec![(10, Reply::Ack)]] {
            let (answer, took) = decide(replies, true);
            assert_eq!(answer, Outcome::Closed, "a closed channel is not a timeout");
            assert!(took < Duration::from_millis(50), "{took:?}");
        }
    }

    #[test]
    fn tool_hooks_are_summed_at_the_end_of_a_turn_and_every_ten_minutes() {
        let start = Instant::now();
        let mut sums = ToolHooks::default();
        assert_eq!(sums.lines("SessionStart", start), ["hook SessionStart"]);
        assert_eq!(sums.lines("UserPromptSubmit", start), ["hook UserPromptSubmit"]);
        for _ in 0..3 {
            assert!(sums.lines("PreToolUse", start).is_empty());
            assert!(sums.lines("PostToolUse", start).is_empty());
        }
        assert!(sums.lines("PostToolUseFailure", start).is_empty());
        assert_eq!(sums.lines("Notification", start), ["hook Notification"], "other events keep their line");
        assert_eq!(sums.lines("Stop", start), [
            "hooks: PreToolUse=3 PostToolUse=3 PostToolUseFailure=1", "hook Stop",
        ]);
        assert_eq!(sums.lines("Stop", start), ["hook Stop"], "nothing counted, no sum");

        // A turn that runs long still writes its sum every ten minutes.
        assert!(sums.lines("PreToolUse", start).is_empty());
        let later = start + TOOL_HOOKS_EVERY - Duration::from_secs(1);
        assert!(sums.lines("PostToolUse", later).is_empty());
        assert_eq!(sums.lines("PreToolUse", start + TOOL_HOOKS_EVERY), [
            "hooks: PreToolUse=2 PostToolUse=1 PostToolUseFailure=0",
        ]);
        assert!(sums.lines("PostToolUse", start + TOOL_HOOKS_EVERY).is_empty(), "a new sum starts");
        assert_eq!(sums.lines("SessionEnd", start + TOOL_HOOKS_EVERY), [
            "hooks: PreToolUse=0 PostToolUse=1 PostToolUseFailure=0", "hook SessionEnd",
        ]);
        assert_eq!(sums.take(), None);
    }

    #[test]
    fn only_a_relay_waiting_for_a_word_is_kept_past_the_window_lookup() {
        assert!(answers_back("PermissionRequest", &json!({})));
        assert!(answers_back("PreToolUse", &json!({ "nubo_kind": agy_approvals::KIND })));
        for event in ["PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SessionStart", "StatusLine", ""] {
            assert!(!answers_back(event, &json!({})), "{event}");
        }
        assert!(!answers_back("PostToolUse", &json!({ "nubo_kind": agy_approvals::KIND })));
    }

    #[test]
    fn a_release_is_logged_with_a_known_reason_or_unknown() {
        for reason in DECLINE_REASONS {
            assert_eq!(decline_reason(Some(reason)), reason);
        }
        assert_eq!(decline_reason(None), "unknown", "an older island sends none");
        assert_eq!(decline_reason(Some("paused id=1 allow")), "unknown", "free text never reaches the log");
        assert_eq!(decline_reason(Some("PAUSED")), "unknown");
    }

    #[test]
    fn reads_only_the_first_frame_and_preserves_eof_framing() {
        block_on(async {
            assert_eq!(read_frame(&mut &b"one\ntwo\n"[..]).await.unwrap(), b"one");
            assert_eq!(read_frame(&mut &b"one"[..]).await.unwrap(), b"one");
        });
    }

    #[test]
    fn limits_frame_bytes_excluding_the_newline() {
        block_on(async {
            let mut exact = vec![b' '; MAX_PAYLOAD];
            assert_eq!(read_frame(&mut exact.as_slice()).await.unwrap().len(), MAX_PAYLOAD);
            exact.push(b'\n');
            assert_eq!(read_frame(&mut exact.as_slice()).await.unwrap().len(), MAX_PAYLOAD);
            exact.insert(MAX_PAYLOAD, b' ');
            assert!(read_frame(&mut exact.as_slice()).await.is_none());
            assert!(read_frame(&mut &exact[..MAX_PAYLOAD + 1]).await.is_none());
        });
    }

    /// The card's fast exit: the relay hanging up (Claude Code ended it because
    /// the prompt was answered in the terminal) is seen at once, and a relay
    /// that is still waiting is not mistaken for one that left.
    #[test]
    fn a_relay_that_hangs_up_is_seen_at_once() {
        block_on(async {
            let (mut ours, theirs) = tokio::io::duplex(64);
            let waiting = tokio::time::timeout(Duration::from_millis(50), client_gone(&mut ours)).await;
            assert!(waiting.is_err(), "a live relay must not count as gone");
            drop(theirs);
            let gone = tokio::time::timeout(Duration::from_millis(50), client_gone(&mut ours)).await;
            assert!(gone.is_ok(), "a closed relay must be seen within the poll");
        });
    }

    #[test]
    fn a_live_relay_with_unread_bytes_is_not_treated_as_disconnected() {
        block_on(async {
            let (mut ours, mut theirs) = tokio::io::duplex(64);
            theirs.write_all(b"still connected").await.unwrap();
            assert!(tokio::time::timeout(Duration::from_millis(50), client_gone(&mut ours)).await.is_err());
            drop(theirs);
            assert!(tokio::time::timeout(Duration::from_millis(50), client_gone(&mut ours)).await.is_ok());
        });
    }
}
