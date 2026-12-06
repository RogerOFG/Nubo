use super::*;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use dbus::arg::{ArgType, PropMap, RefArg};
use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
use dbus::blocking::Connection;
use dbus::message::MessageType;
use dbus::Message;
use tauri::Emitter;

const BUS: &str = "org.mpris.MediaPlayer2.spotify";
const PATH: &str = "/org/mpris/MediaPlayer2";
const ROOT: &str = "org.mpris.MediaPlayer2";
const PLAYER: &str = "org.mpris.MediaPlayer2.Player";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const DBUS: &str = "org.freedesktop.DBus";
/// A call to Spotify never holds anything up for longer.
const CALL: Duration = Duration::from_millis(1500);
/// The listener sleeps on the bus; this only bounds a lost wake-up.
const IDLE_WAIT: Duration = Duration::from_secs(3600);
const FLATPAK_ID: &str = "com.spotify.Client";

const RULES: [&str; 3] = [
        "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.mpris.MediaPlayer2.spotify'",
        "type='signal',sender='org.mpris.MediaPlayer2.spotify',path='/org/mpris/MediaPlayer2',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'",
        "type='signal',sender='org.mpris.MediaPlayer2.spotify',path='/org/mpris/MediaPlayer2',interface='org.mpris.MediaPlayer2.Player',member='Seeked'",
    ];

struct Shared {
    /// Bumped on every start and stop: a listener from an older one quits.
    generation: u64,
    active: bool,
    /// The listener's unique name, to wake it when it has to stop.
    listener: Option<String>,
    /// Spotify's unique name while it runs: signals from anyone else are ignored.
    owner: Option<String>,
    state: PlayerState,
}

static SHARED: LazyLock<Mutex<Shared>> = LazyLock::new(|| {
    Mutex::new(Shared {
        generation: 0,
        active: false,
        listener: None,
        owner: None,
        state: PlayerState::default(),
    })
});

/// The connection the controls and reads go through, made on first use.
static CONTROL: LazyLock<Mutex<Option<Connection>>> = LazyLock::new(|| Mutex::new(None));

struct ArtCache {
    entries: VecDeque<(String, String)>,
    loading: Option<String>,
}

static ART: LazyLock<Mutex<ArtCache>> = LazyLock::new(|| {
    Mutex::new(ArtCache {
        entries: VecDeque::new(),
        loading: None,
    })
});

/// Where the listener's news goes: the island, or a test.
#[derive(Clone)]
pub enum Out {
    App(AppHandle),
    #[cfg(test)]
    Test(std::sync::mpsc::Sender<PlayerState>),
}

impl Out {
    fn state(&self, state: &PlayerState) {
        match self {
            Out::App(app) => {
                emit_state(app, state);
                want_artwork(app, state);
            }
            #[cfg(test)]
            Out::Test(tx) => {
                let _ = tx.send(state.clone());
            }
        }
    }
}

// ── Values from the bus ───────────────────────────────────────────────────

/// A D-Bus argument as a plain Value (variants unwrapped).
pub fn value_of(arg: &dyn RefArg) -> Value {
    match arg.arg_type() {
        ArgType::Variant => arg
            .as_iter()
            .and_then(|mut it| it.next().map(value_of))
            .unwrap_or(Value::Other),
        ArgType::String | ArgType::ObjectPath | ArgType::Signature => arg
            .as_str()
            .map(|s| Value::Str(s.to_string()))
            .unwrap_or(Value::Other),
        ArgType::Boolean => arg
            .as_i64()
            .map(|n| Value::Bool(n != 0))
            .unwrap_or(Value::Other),
        ArgType::Double => arg.as_f64().map(Value::Float).unwrap_or(Value::Other),
        ArgType::UInt64 => arg
            .as_u64()
            .map(|n| Value::Int(n.min(i64::MAX as u64) as i64))
            .unwrap_or(Value::Other),
        ArgType::Byte
        | ArgType::Int16
        | ArgType::UInt16
        | ArgType::Int32
        | ArgType::UInt32
        | ArgType::Int64 => arg.as_i64().map(Value::Int).unwrap_or(Value::Other),
        ArgType::Array => {
            let Some(items) = arg.as_iter() else {
                return Value::Other;
            };
            if arg.signature().starts_with("a{") {
                let mut map = Vec::new();
                let mut items = items;
                while let (Some(k), Some(v)) = (items.next(), items.next()) {
                    if let Some(key) = k.as_str() {
                        map.push((key.to_string(), value_of(v)));
                    }
                }
                Value::Map(map)
            } else {
                Value::Strs(
                    items
                        .filter_map(|v| match value_of(v) {
                            Value::Str(s) => Some(s),
                            _ => None,
                        })
                        .collect(),
                )
            }
        }
        _ => Value::Other,
    }
}

pub fn props_of(map: &PropMap) -> Vec<(String, Value)> {
    map.iter()
        .map(|(k, v)| (k.clone(), value_of(&v.0)))
        .collect()
}

// ── Start / stop ──────────────────────────────────────────────────────────

pub fn sync(app: &AppHandle, on: bool) {
    set_active(Out::App(app.clone()), on);
}

pub fn set_active(out: Out, on: bool) {
    let wake = {
        let mut s = SHARED.lock().unwrap();
        if s.active == on {
            return;
        }
        s.active = on;
        s.generation += 1;
        s.owner = None;
        s.state = PlayerState {
            installed: installed(),
            ..PlayerState::default()
        };
        s.listener.take()
    };
    if on {
        let generation = SHARED.lock().unwrap().generation;
        let spawned = std::thread::Builder::new()
            .name("nubo-spotify".into())
            .spawn(move || listen(out, generation));
        if let Err(err) = spawned {
            crate::log::line(format!("spotify: no listener thread: {err}"));
        }
    } else {
        if let Some(name) = wake {
            wake_listener(&name);
        }
        let state = SHARED.lock().unwrap().state.clone();
        out.state(&state);
    }
}

fn current(generation: u64) -> bool {
    let s = SHARED.lock().unwrap();
    s.active && s.generation == generation
}

/// Any message to its unique name gets the listener off the bus.
fn wake_listener(name: &str) {
    let Ok(msg) = Message::new_method_call(name, "/", "org.freedesktop.DBus.Peer", "Ping") else {
        return;
    };
    let mut msg = msg;
    msg.set_no_reply(true);
    with_control(|c| {
        let _ = c.channel().send(msg);
        c.channel().flush();
        Ok(())
    });
}

/// Listener threads alive (tests: turning the pill off really ends one).
#[cfg(test)]
static ALIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn listen(out: Out, generation: u64) {
    #[cfg(test)]
    ALIVE.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    listen_on_bus(out, generation);
    #[cfg(test)]
    ALIVE.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
}

fn listen_on_bus(out: Out, generation: u64) {
    let conn = match Connection::new_session() {
        Ok(c) => c,
        Err(err) => {
            crate::log::line(format!("spotify: no session bus: {err}"));
            return;
        }
    };
    {
        let mut s = SHARED.lock().unwrap();
        if !(s.active && s.generation == generation) {
            return;
        }
        s.listener = Some(conn.unique_name().to_string());
    }
    for rule in RULES {
        if let Err(err) = conn.add_match_no_cb(rule) {
            crate::log::line(format!("spotify: match refused: {err}"));
        }
    }
    // Spotify may have started before the pill was declared.
    read_everything(&conn, &out, generation);

    while current(generation) {
        match conn.channel().blocking_pop_message(IDLE_WAIT) {
            Ok(Some(msg)) => handle(&conn, &out, generation, &msg),
            Ok(None) => {}
            Err(err) => {
                crate::log::line(format!("spotify: bus lost: {err}"));
                break;
            }
        }
    }
}

fn handle(conn: &Connection, out: &Out, generation: u64, msg: &Message) {
    if msg.msg_type() != MessageType::Signal || !current(generation) {
        return;
    }
    let interface = msg.interface().map(|i| i.to_string()).unwrap_or_default();
    let member = msg.member().map(|m| m.to_string()).unwrap_or_default();
    let sender = msg.sender().map(|s| s.to_string());

    match (interface.as_str(), member.as_str()) {
        (DBUS, "NameOwnerChanged") => {
            let Ok((name, _old, new)) = msg.read3::<String, String, String>() else {
                return;
            };
            if name != BUS {
                return;
            }
            if new.is_empty() {
                // Spotify quit: nothing is playing anymore.
                let state = {
                    let mut s = SHARED.lock().unwrap();
                    s.owner = None;
                    s.state.running = false;
                    s.state.clear(now_ms());
                    s.state.clone()
                };
                out.state(&state);
            } else {
                read_everything(conn, out, generation);
            }
        }
        (PROPERTIES, "PropertiesChanged") => {
            if !from_owner(sender.as_deref()) {
                return;
            }
            let Ok((iface, changed, invalidated)) = msg.read3::<String, PropMap, Vec<String>>()
            else {
                return;
            };
            if iface != PLAYER {
                return;
            }
            let mut props = props_of(&changed);
            // Properties that changed without their value: read them.
            for name in invalidated {
                if let Some(v) = get_property(conn, &name) {
                    props.push((name, v));
                }
            }
            apply_and_emit(conn, out, &props);
        }
        (PLAYER, "Seeked") => {
            if !from_owner(sender.as_deref()) {
                return;
            }
            let Ok(us) = msg.read1::<i64>() else { return };
            apply_and_emit(conn, out, &[("Position".into(), Value::Int(us))]);
        }
        _ => {}
    }
}

fn from_owner(sender: Option<&str>) -> bool {
    let s = SHARED.lock().unwrap();
    match (&s.owner, sender) {
        (Some(owner), Some(sender)) => owner == sender,
        // The owner isn't known yet: the bus only routes Spotify's to us.
        (None, _) => true,
        _ => false,
    }
}

/// Applies a change; when the status or the track moved, reads the
/// position (never signalled), then tells the island.
fn apply_and_emit(conn: &Connection, out: &Out, props: &[(String, Value)]) {
    let applied = SHARED.lock().unwrap().state.apply(props, now_ms());
    if (applied.status_changed || applied.track_changed) && !applied.position_set {
        if let Some(position) = get_property(conn, "Position") {
            SHARED
                .lock()
                .unwrap()
                .state
                .apply(&[("Position".into(), position)], now_ms());
        }
    }
    let state = SHARED.lock().unwrap().state.clone();
    out.state(&state);
}

fn get_property(conn: &Connection, name: &str) -> Option<Value> {
    let proxy = conn.with_proxy(BUS, PATH, CALL);
    let v: Box<dyn RefArg> = proxy.get(PLAYER, name).ok()?;
    Some(value_of(&v))
}

fn name_owner(conn: &Connection) -> Option<String> {
    let proxy = conn.with_proxy(DBUS, "/org/freedesktop/DBus", CALL);
    let (owner,): (String,) = proxy.method_call(DBUS, "GetNameOwner", (BUS,)).ok()?;
    Some(owner)
}

/// Whom Spotify is, and all of its Player properties.
fn read_everything(conn: &Connection, out: &Out, generation: u64) {
    let owner = name_owner(conn);
    let props = owner.as_ref().and_then(|_| {
        let proxy = conn.with_proxy(BUS, PATH, CALL);
        proxy.get_all(PLAYER).ok().map(|m| props_of(&m))
    });
    let state = {
        let mut s = SHARED.lock().unwrap();
        if !(s.active && s.generation == generation) {
            return;
        }
        s.owner = owner.clone();
        s.state.running = owner.is_some();
        s.state.installed = owner.is_some() || installed();
        let now = now_ms();
        match props {
            Some(props) => {
                s.state.apply(&props, now);
            }
            None => s.state.clear(now),
        }
        s.state.clone()
    };
    out.state(&state);
}

/// Runs `f` on the control connection, made (again) when needed.
fn with_control<R>(f: impl FnOnce(&Connection) -> Result<R, dbus::Error>) -> Option<R> {
    let mut slot = CONTROL.lock().unwrap();
    if slot.as_ref().is_none_or(|c| !c.channel().is_connected()) {
        *slot = Connection::new_session().ok();
    }
    let conn = slot.as_ref()?;
    f(conn).ok()
}

pub fn refresh(out: &Out) -> Option<PlayerState> {
    let generation = {
        let s = SHARED.lock().unwrap();
        if !s.active {
            return None;
        }
        s.generation
    };
    let read = with_control(|c| {
        let owner = name_owner(c);
        let props = match owner {
            Some(_) => Some(props_of(&c.with_proxy(BUS, PATH, CALL).get_all(PLAYER)?)),
            None => None,
        };
        Ok((owner, props))
    });
    let state = {
        let mut s = SHARED.lock().unwrap();
        if !(s.active && s.generation == generation) {
            return None;
        }
        if let Some((owner, props)) = read {
            s.owner = owner.clone();
            s.state.running = owner.is_some();
            s.state.installed = owner.is_some() || installed();
            let now = now_ms();
            match props {
                Some(props) => {
                    s.state.apply(&props, now);
                }
                None => s.state.clear(now),
            }
        }
        s.state.clone()
    };
    out.state(&state);
    Some(state)
}

pub fn control(out: &Out, action: &str, value: Option<f64>) -> bool {
    let (active, state) = {
        let s = SHARED.lock().unwrap();
        (s.active && s.owner.is_some(), s.state.clone())
    };
    if !active {
        return false;
    }
    let v = value.unwrap_or(0.0);
    let now = now_ms();
    let done = with_control(|c| {
        let p = c.with_proxy(BUS, PATH, CALL);
        match action {
            "playPause" => p.method_call(PLAYER, "PlayPause", ()),
            "next" => p.method_call(PLAYER, "Next", ()),
            "previous" => p.method_call(PLAYER, "Previous", ()),
            "seek" => {
                let Some(track) = state.track.as_ref() else {
                    return Err(dbus::Error::new_failed("no track"));
                };
                let target = v.clamp(0.0, (track.duration - 1.0).max(0.0));
                let target_us = (target * 1_000_000.0) as i64;
                match dbus::Path::new(track.object_path.clone()) {
                    Ok(path) => p.method_call(PLAYER, "SetPosition", (path, target_us)),
                    // Not an object path (old Spotify builds): seek by the difference.
                    Err(_) => {
                        let from = (state.position_at_time(now) * 1_000_000.0) as i64;
                        p.method_call(PLAYER, "Seek", (target_us - from,))
                    }
                }
            }
            "shuffle" => p.set(PLAYER, "Shuffle", v != 0.0),
            "repeat" => p.set(
                PLAYER,
                "LoopStatus",
                if v != 0.0 { "Playlist" } else { "None" },
            ),
            "volume" => p.set(PLAYER, "Volume", (v / 100.0).clamp(0.0, 1.0)),
            _ => Err(dbus::Error::new_failed("unknown action")),
        }
    })
    .is_some();
    if !done {
        return false;
    }
    // Spotify doesn't always signal these: show them at once, as the Mac does.
    let optimistic: Option<(String, Value)> = match action {
        "seek" => state.track.as_ref().map(|t| {
            let target = v.clamp(0.0, (t.duration - 1.0).max(0.0));
            ("Position".into(), Value::Int((target * 1_000_000.0) as i64))
        }),
        "shuffle" => Some(("Shuffle".into(), Value::Bool(v != 0.0))),
        "repeat" => Some((
            "LoopStatus".into(),
            Value::Str(if v != 0.0 { "Playlist" } else { "None" }.into()),
        )),
        "volume" => Some(("Volume".into(), Value::Float((v / 100.0).clamp(0.0, 1.0)))),
        _ => None,
    };
    if let Some(prop) = optimistic {
        let state = {
            let mut s = SHARED.lock().unwrap();
            s.state.apply(&[prop], now_ms());
            s.state.clone()
        };
        out.state(&state);
    }
    true
}

// ── Launching ─────────────────────────────────────────────────────────────

/// How to start Spotify: the `spotify` on PATH, else the Flatpak, else the Snap.
fn launcher() -> Option<Vec<std::ffi::OsString>> {
    if let Some(bin) = crate::platform::find_on_path("spotify") {
        return Some(vec![bin.into()]);
    }
    let home = crate::platform::home_dir();
    let flatpak = [
        PathBuf::from("/var/lib/flatpak/app").join(FLATPAK_ID),
        home.join(".local/share/flatpak/app").join(FLATPAK_ID),
    ];
    if flatpak.iter().any(|p| p.is_dir()) {
        if let Some(bin) = crate::platform::find_on_path("flatpak") {
            return Some(vec![bin.into(), "run".into(), FLATPAK_ID.into()]);
        }
    }
    let snap = PathBuf::from("/snap/bin/spotify");
    if snap.is_file() {
        return Some(vec![snap.into()]);
    }
    None
}

pub fn installed() -> bool {
    launcher().is_some()
}

pub fn open() -> bool {
    // Running: bring it forward when it says it can.
    let raised = with_control(|c| {
        if name_owner(c).is_none() {
            return Ok(false);
        }
        let p = c.with_proxy(BUS, PATH, CALL);
        let can: bool = p.get(ROOT, "CanRaise").unwrap_or(false);
        if can {
            p.method_call::<(), _, _, _>(ROOT, "Raise", ())?;
        }
        Ok(can)
    })
    .unwrap_or(false);
    if raised {
        return true;
    }
    // Otherwise start it; a second `spotify` brings the running one forward.
    if let Some(argv) = launcher() {
        use std::os::unix::process::CommandExt;
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        match cmd.spawn() {
            Ok(mut child) => {
                // Reaped when it exits, so it never lingers as a zombie.
                let _ = std::thread::Builder::new()
                    .name("nubo-spotify-child".into())
                    .spawn(move || {
                        let _ = child.wait();
                    });
                return true;
            }
            Err(err) => crate::log::line(format!("spotify: could not start it: {err}")),
        }
    }
    crate::platform::open_url(DOWNLOAD_URL);
    false
}

// ── Artwork ───────────────────────────────────────────────────────────────

/// The current track's cover, as a data URL: the page may not load a remote
/// image (CSP), and only Spotify's CDN or a local file is read.
fn want_artwork(app: &AppHandle, state: &PlayerState) {
    let Some(url) = state.track.as_ref().and_then(|t| t.art_url.clone()) else {
        return;
    };
    {
        let mut art = ART.lock().unwrap();
        if let Some((_, data)) = art.entries.iter().find(|(u, _)| *u == url) {
            let _ = app.emit_to(
                crate::island::WINDOW_LABEL,
                ARTWORK_EVENT,
                Artwork {
                    art_url: url.clone(),
                    data_url: data.clone(),
                },
            );
            return;
        }
        if art.loading.as_deref() == Some(url.as_str()) {
            return;
        }
        art.loading = Some(url.clone());
    }
    let app = app.clone();
    match artwork_source(&url) {
        Some(ArtSource::Https(remote)) => {
            // Pause means nothing reaches the network.
            if crate::integrations::PAUSED.load(std::sync::atomic::Ordering::Relaxed) {
                ART.lock().unwrap().loading = None;
                return;
            }
            tauri::async_runtime::spawn(async move {
                let bytes = fetch(&remote).await;
                finish_artwork(&app, url, bytes);
            });
        }
        Some(ArtSource::File(path)) => {
            tauri::async_runtime::spawn_blocking(move || {
                let bytes = std::fs::metadata(&path)
                    .ok()
                    .filter(|m| m.is_file() && m.len() as usize <= ARTWORK_LIMIT)
                    .and_then(|_| std::fs::read(&path).ok());
                finish_artwork(&app, url, bytes);
            });
        }
        None => {
            ART.lock().unwrap().loading = None;
        }
    }
}

async fn fetch(url: &str) -> Option<Vec<u8>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    crate::net::read_capped(response, ARTWORK_LIMIT).await.ok()
}

fn finish_artwork(app: &AppHandle, url: String, bytes: Option<Vec<u8>>) {
    let data = bytes.as_deref().and_then(data_url);
    let mut art = ART.lock().unwrap();
    if art.loading.as_deref() == Some(url.as_str()) {
        art.loading = None;
    }
    let Some(data) = data else { return };
    art.entries.retain(|(u, _)| *u != url);
    art.entries.push_back((url.clone(), data.clone()));
    while art.entries.len() > 12 {
        art.entries.pop_front();
    }
    drop(art);
    // Only if it is still the track on screen.
    let current = SHARED
        .lock()
        .unwrap()
        .state
        .track
        .as_ref()
        .and_then(|t| t.art_url.clone());
    if current.as_deref() == Some(url.as_str()) {
        let _ = app.emit_to(
            crate::island::WINDOW_LABEL,
            ARTWORK_EVENT,
            Artwork {
                art_url: url,
                data_url: data,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dbus::arg::Variant;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    fn var<T: RefArg + 'static>(v: T) -> Variant<Box<dyn RefArg>> {
        Variant(Box::new(v))
    }

    #[test]
    fn dbus_variants_become_plain_values() {
        assert_eq!(
            value_of(&var("Playing".to_string())),
            Value::Str("Playing".into())
        );
        assert_eq!(value_of(&var(true)), Value::Bool(true));
        assert_eq!(value_of(&var(0.5f64)), Value::Float(0.5));
        assert_eq!(value_of(&var(42u64)), Value::Int(42));
        assert_eq!(value_of(&var(-7i64)), Value::Int(-7));
        assert_eq!(value_of(&var(3i32)), Value::Int(3));
        assert_eq!(
            value_of(&var(dbus::Path::new("/com/spotify/track/abc").unwrap())),
            Value::Str("/com/spotify/track/abc".into())
        );
        assert_eq!(
            value_of(&var(vec!["A".to_string(), "B".to_string()])),
            Value::Strs(vec!["A".into(), "B".into()])
        );
    }

    #[test]
    fn spotify_metadata_from_the_bus_parses_into_a_track() {
        // What Spotify 1.2 sends, types included.
        let mut meta: PropMap = HashMap::new();
        meta.insert(
            "mpris:trackid".into(),
            var(dbus::Path::new("/com/spotify/track/4uLU6hMCjMI75M1A2tKUQC").unwrap()),
        );
        meta.insert("mpris:length".into(), var(213_000_000u64));
        meta.insert(
            "mpris:artUrl".into(),
            var("https://i.scdn.co/image/ab67616d0000b273abc".to_string()),
        );
        meta.insert(
            "xesam:title".into(),
            var("Never Gonna Give You Up - Remastered 2022".to_string()),
        );
        meta.insert("xesam:artist".into(), var(vec!["Rick Astley".to_string()]));
        meta.insert(
            "xesam:album".into(),
            var("Whenever You Need Somebody".to_string()),
        );
        meta.insert(
            "xesam:url".into(),
            var("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC".to_string()),
        );
        let mut props: PropMap = HashMap::new();
        props.insert("Metadata".into(), var(meta));
        props.insert("PlaybackStatus".into(), var("Playing".to_string()));
        props.insert("Shuffle".into(), var(true));
        props.insert("LoopStatus".into(), var("Track".to_string()));
        props.insert("Volume".into(), var(0.42f64));
        props.insert("Position".into(), var(12_500_000i64));

        let mut state = PlayerState::default();
        let applied = state.apply(&props_of(&props), 1_000.0);
        assert!(applied.track_changed && applied.status_changed && applied.position_set);
        let track = state.track.clone().unwrap();
        assert_eq!(track.id, "spotify:track:4uLU6hMCjMI75M1A2tKUQC");
        assert_eq!(track.title, "Never Gonna Give You Up");
        assert_eq!(track.artist, "Rick Astley");
        assert_eq!(track.album, "Whenever You Need Somebody");
        assert_eq!(track.duration, 213.0);
        assert_eq!(
            track.art_url.as_deref(),
            Some("https://i.scdn.co/image/ab67616d0000b273abc")
        );
        assert_eq!(
            track.object_path,
            "/com/spotify/track/4uLU6hMCjMI75M1A2tKUQC"
        );
        assert!(state.playing && state.shuffle && state.repeat);
        assert_eq!(state.volume, 42);
        assert_eq!(state.position, 12.5);
        assert_eq!(state.position_at, 1_000.0);
    }

    /// End to end against a fake Spotify on a private session bus:
    /// `dbus-run-session -- cargo test -p nubo --lib spotify -- --ignored`
    #[test]
    #[ignore]
    fn the_listener_follows_and_drives_a_fake_spotify_over_the_session_bus() {
        let calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let service = {
            let calls = calls.clone();
            let stop = stop.clone();
            std::thread::spawn(move || fake_spotify(calls, stop))
        };
        std::thread::sleep(Duration::from_millis(300));

        let (tx, rx) = std::sync::mpsc::channel();
        let out = Out::Test(tx);
        let next = || {
            rx.recv_timeout(Duration::from_secs(3))
                .expect("a state from the listener")
        };

        // Declared: the listener reads what is already playing.
        set_active(out.clone(), true);
        let state = next();
        assert!(state.running);
        let track = state.track.clone().unwrap();
        assert_eq!(track.id, "spotify:track:fake1");
        assert_eq!(track.title, "Fake Song");
        assert_eq!(track.artist, "Fake Artist, Guest");
        assert_eq!(track.duration, 180.0);
        assert!(state.playing);
        assert_eq!(state.volume, 80);
        assert_eq!(state.position, 30.0);

        // A control goes out; Spotify's PropertiesChanged comes back, and
        // the position is read again because the status moved.
        assert!(control(&out, "playPause", None));
        let state = next();
        assert!(!state.playing);
        assert_eq!(state.position, 31.0);

        assert!(control(&out, "seek", Some(60.0)));
        assert_eq!(next().position, 60.0);
        assert!(control(&out, "shuffle", Some(1.0)));
        assert!(next().shuffle);
        assert!(control(&out, "volume", Some(25.0)));
        assert_eq!(next().volume, 25);
        assert!(!control(&out, "dance", None));
        assert_eq!(
            *calls.lock().unwrap(),
            vec![
                "PlayPause",
                "SetPosition /com/spotify/track/fake1 60000000",
                "Set Shuffle",
                "Set Volume"
            ]
        );

        // Spotify quits: nothing plays any more.
        stop.store(true, Ordering::Relaxed);
        let _ = service.join();
        let state = next();
        assert!(!state.running);
        assert_eq!(state.track, None);
        assert!(!control(&out, "next", None));

        // Undeclared: the thread leaves the bus at once.
        set_active(out.clone(), false);
        let _ = next();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while ALIVE.load(Ordering::SeqCst) > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(ALIVE.load(Ordering::SeqCst), 0);
        assert_eq!(refresh(&out), None);
    }

    /// A minimal MPRIS player: GetAll, Get, Set and the Player methods,
    /// signalling its status like Spotify. Releases its name when told to stop.
    fn fake_spotify(calls: Arc<Mutex<Vec<String>>>, stop: Arc<AtomicBool>) {
        let conn = Connection::new_session().unwrap();
        conn.request_name(BUS, false, true, true).unwrap();
        let mut playing = true;
        let mut position: i64 = 30_000_000;
        let player = |playing: bool, position: i64| {
            let mut meta: PropMap = HashMap::new();
            meta.insert(
                "mpris:trackid".into(),
                var(dbus::Path::new("/com/spotify/track/fake1").unwrap()),
            );
            meta.insert("mpris:length".into(), var(180_000_000u64));
            meta.insert("xesam:title".into(), var("Fake Song (Live)".to_string()));
            meta.insert(
                "xesam:artist".into(),
                var(vec!["Fake Artist".to_string(), "Guest".to_string()]),
            );
            meta.insert("xesam:album".into(), var("Fake Album".to_string()));
            let mut props: PropMap = HashMap::new();
            props.insert("Metadata".into(), var(meta));
            props.insert(
                "PlaybackStatus".into(),
                var(if playing { "Playing" } else { "Paused" }.to_string()),
            );
            props.insert("Volume".into(), var(0.8f64));
            props.insert("Position".into(), var(position));
            props
        };
        while !stop.load(Ordering::Relaxed) {
            let Ok(Some(msg)) = conn
                .channel()
                .blocking_pop_message(Duration::from_millis(50))
            else {
                continue;
            };
            if msg.msg_type() != MessageType::MethodCall {
                continue;
            }
            let member = msg.member().map(|m| m.to_string()).unwrap_or_default();
            let mut signal = None;
            let reply = match member.as_str() {
                "GetAll" => msg.method_return().append1(player(playing, position)),
                "Get" => {
                    let (_, name): (String, String) = msg.read2().unwrap();
                    let props = player(playing, position);
                    match props.get(&name) {
                        Some(v) => msg.method_return().append1(var(value_box(&v.0))),
                        None => Message::error(
                            &msg,
                            &"org.freedesktop.DBus.Error.UnknownProperty".into(),
                            &std::ffi::CString::new("no").unwrap(),
                        ),
                    }
                }
                "Set" => {
                    let (_, name): (String, String) = msg.read2().unwrap();
                    calls.lock().unwrap().push(format!("Set {name}"));
                    msg.method_return()
                }
                "SetPosition" => {
                    let (path, us): (dbus::Path, i64) = msg.read2().unwrap();
                    calls
                        .lock()
                        .unwrap()
                        .push(format!("SetPosition {path} {us}"));
                    position = us;
                    msg.method_return()
                }
                "PlayPause" => {
                    calls.lock().unwrap().push("PlayPause".into());
                    playing = !playing;
                    position += 1_000_000;
                    let mut changed: PropMap = HashMap::new();
                    changed.insert(
                        "PlaybackStatus".into(),
                        var(if playing { "Playing" } else { "Paused" }.to_string()),
                    );
                    signal = Some(
                        Message::new_signal(PATH, PROPERTIES, "PropertiesChanged")
                            .unwrap()
                            .append3(PLAYER, changed, Vec::<String>::new()),
                    );
                    msg.method_return()
                }
                other => {
                    calls.lock().unwrap().push(other.to_string());
                    msg.method_return()
                }
            };
            let _ = conn.channel().send(reply);
            if let Some(signal) = signal {
                let _ = conn.channel().send(signal);
            }
        }
        let _ = conn.release_name(BUS);
        conn.channel().flush();
    }

    fn value_box(v: &Box<dyn RefArg>) -> Box<dyn RefArg> {
        v.box_clone()
    }
}
