use super::*;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use windows::core::Interface;
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
    GlobalSystemMediaTransportControlsSessionMediaProperties as MediaProperties,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};
use windows::Media::MediaPlaybackAutoRepeatMode;
use windows::Storage::Streams::DataReader;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume,
    MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

/// What wakes the listener.
enum Wake {
    /// The session's track, status or timeline moved.
    Changed,
    /// A player appeared or went away: find Spotify's session again.
    Sessions,
    Level(tokio::sync::oneshot::Sender<f64>),
    Stop,
}

struct Shared {
    /// Bumped on every start and stop: a listener from an older one quits.
    generation: u64,
    active: bool,
    wake: Option<Sender<Wake>>,
    state: PlayerState,
}

static SHARED: LazyLock<Mutex<Shared>> = LazyLock::new(|| {
    Mutex::new(Shared {
        generation: 0,
        active: false,
        wake: None,
        state: PlayerState::default(),
    })
});

/// Covers already read, by the track's art key; the newest last.
static ART: LazyLock<Mutex<VecDeque<(String, String)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

/// WinRT and Core Audio need COM on the calling thread. A thread that has it
/// already, in either model, keeps it.
fn com() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

fn current(generation: u64) -> bool {
    let s = SHARED.lock().unwrap();
    s.active && s.generation == generation
}

// ── Start / stop ──────────────────────────────────────────────────────────

pub fn sync(app: &AppHandle, on: bool) {
    let (tx, rx) = mpsc::channel();
    let (old, generation, state) = {
        let mut s = SHARED.lock().unwrap();
        if s.active == on {
            return;
        }
        s.active = on;
        s.generation += 1;
        s.state = PlayerState {
            installed: installed(),
            ..PlayerState::default()
        };
        let old = s.wake.take();
        if on {
            s.wake = Some(tx.clone());
        }
        (old, s.generation, s.state.clone())
    };
    if let Some(old) = old {
        let _ = old.send(Wake::Stop);
    }
    if on {
        let app = app.clone();
        let spawned = std::thread::Builder::new()
            .name("nubo-spotify".into())
            .spawn(move || listen(app, generation, tx, rx));
        if let Err(err) = spawned {
            crate::log::line(format!("spotify: no listener thread: {err}"));
        }
    } else {
        emit_state(app, &state);
    }
}

/// Waits on the session's events and tells the island what changed. Nothing
/// runs between events.
fn listen(app: AppHandle, generation: u64, tx: Sender<Wake>, rx: Receiver<Wake>) {
    com();
    let manager = match Manager::RequestAsync().and_then(|op| op.get()) {
        Ok(m) => m,
        Err(err) => {
            crate::log::line(format!("spotify: no media sessions: {err}"));
            return;
        }
    };
    let sessions_token = {
        let tx = tx.clone();
        manager
            .SessionsChanged(&TypedEventHandler::new(move |_, _| {
                let _ = tx.send(Wake::Sessions);
                Ok(())
            }))
            .ok()
    };

    let mut bound: Option<Bound> = None;
    let mut rebind = true;
    let mut refresh = true;
    let mut meter = MeterCache::default();
    while current(generation) {
        if rebind {
            if let Some(b) = bound.take() {
                b.unbind();
            }
            bound = find_session(&manager).and_then(|s| Bound::bind(s, &tx));
            rebind = false;
        }
        if refresh {
            read_and_emit(&app, generation, bound.as_ref().map(|b| &b.session));
            refresh = false;
        }

        // Events come in bursts (a new track moves everything): one read each.
        let Ok(first) = rx.recv() else { break };
        let mut stop = false;
        for event in std::iter::once(first).chain(rx.try_iter()) {
            match event {
                Wake::Changed => refresh = true,
                Wake::Sessions => {
                    rebind = true;
                    refresh = true;
                    meter = MeterCache::default();
                }
                Wake::Level(reply) => {
                    if !reply.is_closed() && current(generation) {
                        let _ = reply.send(meter.sample());
                    }
                }
                Wake::Stop => {
                    stop = true;
                    break;
                }
            }
        }
        if stop {
            break;
        }
    }

    if let Some(b) = bound {
        b.unbind();
    }
    if let Some(token) = sessions_token {
        let _ = manager.RemoveSessionsChanged(token);
    }
}

/// Spotify's session, with the event handlers that wake the listener.
struct Bound {
    session: Session,
    tokens: [Option<i64>; 3],
}

impl Bound {
    fn bind(session: Session, tx: &Sender<Wake>) -> Option<Bound> {
        let tokens = [
            session.MediaPropertiesChanged(&wake_on(tx)).ok(),
            session.PlaybackInfoChanged(&wake_on(tx)).ok(),
            session.TimelinePropertiesChanged(&wake_on(tx)).ok(),
        ];
        Some(Bound { session, tokens })
    }

    fn unbind(self) {
        let [media, playback, timeline] = self.tokens;
        if let Some(t) = media {
            let _ = self.session.RemoveMediaPropertiesChanged(t);
        }
        if let Some(t) = playback {
            let _ = self.session.RemovePlaybackInfoChanged(t);
        }
        if let Some(t) = timeline {
            let _ = self.session.RemoveTimelinePropertiesChanged(t);
        }
    }
}

/// A handler that wakes the listener, for any of the session's events.
fn wake_on<A: windows::core::RuntimeType + 'static>(
    tx: &Sender<Wake>,
) -> TypedEventHandler<Session, A> {
    let tx = tx.clone();
    TypedEventHandler::new(move |_, _| {
        let _ = tx.send(Wake::Changed);
        Ok(())
    })
}

fn find_session(manager: &Manager) -> Option<Session> {
    let sessions = manager.GetSessions().ok()?;
    (0..sessions.Size().ok()?)
        .filter_map(|i| sessions.GetAt(i).ok())
        .find(|s| {
            s.SourceAppUserModelId()
                .is_ok_and(|id| is_spotify_app(&id.to_string_lossy()))
        })
}

// ── Reading ───────────────────────────────────────────────────────────────

/// Everything the session says, as it is now.
struct Snapshot {
    track: Option<Track>,
    playing: bool,
    position: f64,
    /// When Windows last updated the position (Unix ms), if it says.
    updated_at: Option<f64>,
    shuffle: bool,
    repeat: bool,
}

fn snapshot(session: &Session) -> windows::core::Result<(Snapshot, MediaProperties)> {
    let props = session.TryGetMediaPropertiesAsync()?.get()?;
    let timeline = session.GetTimelineProperties()?;
    let start = timeline.StartTime()?.Duration;
    let duration = ticks_to_secs(timeline.EndTime()?.Duration - start);
    let track = windows_track(
        &props.Title()?.to_string_lossy(),
        &props.Artist()?.to_string_lossy(),
        &props.AlbumTitle()?.to_string_lossy(),
        duration,
    );
    let info = session.GetPlaybackInfo()?;
    let snapshot = Snapshot {
        playing: info.PlaybackStatus()? == Status::Playing && track.is_some(),
        track,
        position: ticks_to_secs(timeline.Position()?.Duration - start),
        updated_at: windows_time_to_unix_ms(timeline.LastUpdatedTime()?.UniversalTime),
        shuffle: info
            .IsShuffleActive()
            .and_then(|r| r.Value())
            .unwrap_or(false),
        repeat: info
            .AutoRepeatMode()
            .and_then(|r| r.Value())
            .is_ok_and(|mode| mode != MediaPlaybackAutoRepeatMode::None),
    };
    Ok((snapshot, props))
}

fn read_and_emit(app: &AppHandle, generation: u64, session: Option<&Session>) {
    let read = session.and_then(|s| snapshot(s).ok());
    let volume = read.as_ref().and_then(|_| spotify_volume());
    let now = now_ms();
    let (state, props) = {
        let mut s = SHARED.lock().unwrap();
        if !(s.active && s.generation == generation) {
            return;
        }
        let props = match read {
            Some((snap, props)) => {
                s.state.running = true;
                s.state.installed = true;
                s.state.track = snap.track;
                s.state.playing = snap.playing;
                // The position was true when Windows last updated it; while
                // playing, the page runs it on from there.
                let at = snap.updated_at.filter(|&t| t <= now).unwrap_or(now);
                s.state.anchor(snap.position, at);
                s.state.shuffle = snap.shuffle;
                s.state.repeat = snap.repeat;
                if let Some(v) = volume {
                    s.state.volume = v;
                }
                Some(props)
            }
            None => {
                s.state.running = false;
                s.state.installed = installed();
                s.state.clear(now);
                None
            }
        };
        (s.state.clone(), props)
    };
    emit_state(app, &state);
    if let (Some(props), Some(track)) = (props, state.track.as_ref()) {
        artwork(app, track, &props);
    }
}

// ── Artwork ───────────────────────────────────────────────────────────────

/// The track's cover, as a data URL (the page may not load anything
/// remote). Read once per track; Spotify sometimes adds the thumbnail a
/// moment after the title, and the next event brings it then.
fn artwork(app: &AppHandle, track: &Track, props: &MediaProperties) {
    use tauri::Emitter;
    let Some(key) = track.art_url.clone() else {
        return;
    };
    let cached = ART
        .lock()
        .unwrap()
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, d)| d.clone());
    let data = match cached {
        Some(data) => data,
        None => {
            let Some(data) = thumbnail(props).as_deref().and_then(data_url) else {
                return;
            };
            let mut art = ART.lock().unwrap();
            art.push_back((key.clone(), data.clone()));
            while art.len() > 12 {
                art.pop_front();
            }
            data
        }
    };
    let _ = app.emit_to(
        crate::island::WINDOW_LABEL,
        ARTWORK_EVENT,
        Artwork {
            art_url: key,
            data_url: data,
        },
    );
}

fn thumbnail(props: &MediaProperties) -> Option<Vec<u8>> {
    let stream = props.Thumbnail().ok()?.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()?;
    if size == 0 || size > ARTWORK_LIMIT as u64 {
        return None;
    }
    let reader = DataReader::CreateDataReader(&stream).ok()?;
    let loaded = reader.LoadAsync(size as u32).ok()?.get().ok()?;
    let mut bytes = vec![0u8; loaded as usize];
    reader.ReadBytes(&mut bytes).ok()?;
    Some(bytes)
}

// ── Volume: Spotify in the Windows mixer ──────────────────────────────────

/// Spotify's audio sessions on the active outputs.
fn spotify_audio() -> Vec<ISimpleAudioVolume> {
    spotify_controls()
        .into_iter()
        .filter_map(|c| c.cast::<ISimpleAudioVolume>().ok())
        .collect()
}

/// How loud Spotify is right now, 0…1: the highest peak of its sessions in
/// the mixer (after their volume, so what is heard). 0 when it has none.
pub async fn level() -> Option<f64> {
    let wake = SHARED.lock().unwrap().wake.clone()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    wake.send(Wake::Level(tx)).ok()?;
    tokio::time::timeout(Duration::from_millis(750), rx)
        .await
        .ok()?
        .ok()
}

// COM interfaces stay on the same thread that created them. Re-enumerate
// periodically to see new audio outputs and discover restarted sessions.
#[derive(Default)]
struct MeterCache {
    meters: Vec<IAudioMeterInformation>,
    refresh_at: Option<Instant>,
}

impl MeterCache {
    fn sample(&mut self) -> f64 {
        let now = Instant::now();
        if self.refresh_at.is_none_or(|at| now >= at) {
            self.meters = spotify_controls()
                .into_iter()
                .filter_map(|control| control.cast::<IAudioMeterInformation>().ok())
                .collect();
            self.refresh_at = Some(now + Duration::from_secs(3));
        }
        let mut peak = 0.0f32;
        self.meters
            .retain(|meter| match unsafe { meter.GetPeakValue() } {
                Ok(value) => {
                    peak = peak.max(value);
                    true
                }
                Err(_) => {
                    self.refresh_at = self
                        .refresh_at
                        .map(|at| at.min(now + Duration::from_millis(500)));
                    false
                }
            });
        f64::from(peak.clamp(0.0, 1.0))
    }
}

/// Spotify's sessions on every active output, not only the default one:
/// Spotify may be sent to other headphones or speakers in Windows' sound settings.
fn spotify_controls() -> Vec<IAudioSessionControl2> {
    com();
    let mut out = Vec::new();
    unsafe {
        let Ok(devices) =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return out;
        };
        let Ok(collection) = devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else {
            return out;
        };
        for d in 0..collection.GetCount().unwrap_or(0) {
            let Ok(device) = collection.Item(d) else {
                continue;
            };
            let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
                continue;
            };
            let Ok(sessions) = manager.GetSessionEnumerator() else {
                continue;
            };
            for i in 0..sessions.GetCount().unwrap_or(0) {
                let Ok(control) = sessions.GetSession(i) else {
                    continue;
                };
                let Ok(control) = control.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                let pid = control.GetProcessId().unwrap_or(0);
                if pid != 0 && is_spotify_process(pid) {
                    out.push(control);
                }
            }
        }
    }
    out
}

fn is_spotify_process(pid: u32) -> bool {
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let named = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(process);
        if named.is_err() {
            return false;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit(['\\', '/'])
            .next()
            .is_some_and(|name| name.eq_ignore_ascii_case("spotify.exe"))
    }
}

/// 0…100, or None while Spotify has no audio session (nothing played yet).
fn spotify_volume() -> Option<i32> {
    let level = unsafe { spotify_audio().first()?.GetMasterVolume().ok()? };
    Some((level * 100.0).round().clamp(0.0, 100.0) as i32)
}

fn set_spotify_volume(percent: f64) -> Option<i32> {
    if !percent.is_finite() {
        return None;
    }
    let level = (percent / 100.0).clamp(0.0, 1.0) as f32;
    let mut confirmed = None;
    for volume in spotify_audio() {
        let actual = unsafe {
            volume
                .SetMasterVolume(level, std::ptr::null())
                .and_then(|_| volume.GetMasterVolume())
        };
        if let Ok(actual) = actual {
            if (actual - level).abs() <= 0.01 {
                confirmed = Some((actual * 100.0).round() as i32);
            }
        }
    }
    confirmed
}

#[test]
#[ignore = "requires Spotify's audio session on an active Windows output"]
fn spotify_volume_changes_in_the_windows_mixer() {
    struct Restore(Vec<(ISimpleAudioVolume, f32)>);
    impl Drop for Restore {
        fn drop(&mut self) {
            for (session, value) in &self.0 {
                let _ = unsafe { session.SetMasterVolume(*value, std::ptr::null()) };
            }
        }
    }
    let restore = Restore(
        spotify_audio()
            .into_iter()
            .filter_map(|session| {
                let volume = unsafe { session.GetMasterVolume().ok()? };
                Some((session, volume))
            })
            .collect(),
    );
    let before = restore
        .0
        .first()
        .expect("Spotify has no audio session on an active output")
        .1;
    let original = (before * 100.0).round() as i32;
    let target = if original > 2 {
        original - 2
    } else {
        original + 2
    };
    assert_eq!(set_spotify_volume(f64::from(target)), Some(target));
    assert!(restore.0.iter().any(|(session, _)| {
        unsafe { session.GetMasterVolume() }.is_ok_and(|v| (v * 100.0).round() as i32 == target)
    }));
}

// ── Commands ──────────────────────────────────────────────────────────────

pub fn refresh(app: &AppHandle) -> Option<PlayerState> {
    let generation = {
        let s = SHARED.lock().unwrap();
        if !s.active {
            return None;
        }
        s.generation
    };
    com();
    let manager = Manager::RequestAsync().and_then(|op| op.get()).ok();
    let session = manager.as_ref().and_then(find_session);
    read_and_emit(app, generation, session.as_ref());
    let s = SHARED.lock().unwrap();
    (s.active && s.generation == generation).then(|| s.state.clone())
}

pub fn control(app: &AppHandle, action: &str, value: Option<f64>) -> bool {
    // Mixer volume is independent of the media session used for playback.
    if action == "volume" {
        if !SHARED.lock().unwrap().active {
            return false;
        }
        let Some(actual) = value.and_then(set_spotify_volume) else {
            return false;
        };
        let state = {
            let mut s = SHARED.lock().unwrap();
            s.state.volume = actual;
            s.state.clone()
        };
        emit_state(app, &state);
        return true;
    }
    let state = {
        let s = SHARED.lock().unwrap();
        if !(s.active && s.state.running) {
            return false;
        }
        s.state.clone()
    };
    com();
    let Some(session) = Manager::RequestAsync()
        .and_then(|op| op.get())
        .ok()
        .and_then(|m| find_session(&m))
    else {
        return false;
    };
    let v = value.unwrap_or(0.0);
    // A request Windows passed on, and the player said yes to.
    macro_rules! asked {
        ($op:expr) => {
            $op.and_then(|op| op.get()).unwrap_or(false)
        };
    }
    let seek_to = state
        .track
        .as_ref()
        .map(|t| v.clamp(0.0, (t.duration - 1.0).max(0.0)));
    let done = match action {
        "playPause" => asked!(session.TryTogglePlayPauseAsync()),
        "next" => asked!(session.TrySkipNextAsync()),
        "previous" => asked!(session.TrySkipPreviousAsync()),
        "seek" => match (
            seek_to,
            session.GetTimelineProperties().and_then(|t| t.StartTime()),
        ) {
            (Some(target), Ok(start)) => {
                asked!(session.TryChangePlaybackPositionAsync(
                    start.Duration + (target * 10_000_000.0) as i64
                ))
            }
            _ => false,
        },
        "shuffle" => asked!(session.TryChangeShuffleActiveAsync(v != 0.0)),
        "repeat" => asked!(session.TryChangeAutoRepeatModeAsync(if v != 0.0 {
            MediaPlaybackAutoRepeatMode::List
        } else {
            MediaPlaybackAutoRepeatMode::None
        })),
        _ => false,
    };
    if !done {
        return false;
    }
    // Show these at once, as the Mac does; the session's events confirm them.
    let optimistic = matches!(action, "seek" | "shuffle" | "repeat");
    if optimistic {
        let state = {
            let mut s = SHARED.lock().unwrap();
            match action {
                "seek" => {
                    if let Some(target) = seek_to {
                        s.state.anchor(target, now_ms());
                    }
                }
                "shuffle" => s.state.shuffle = v != 0.0,
                "repeat" => s.state.repeat = v != 0.0,
                _ => {}
            }
            s.state.clone()
        };
        emit_state(app, &state);
    }
    true
}

// ── Launching ─────────────────────────────────────────────────────────────

/// The installer's copy, or the Microsoft Store's (its app alias).
pub fn installed() -> bool {
    let under =
        |var: &str, rest: &str| std::env::var_os(var).map(|base| PathBuf::from(base).join(rest));
    let desktop = under("APPDATA", r"Spotify\Spotify.exe").is_some_and(|p| p.is_file());
    // An app execution alias is a reparse point that is_file() can't open.
    let store = under("LOCALAPPDATA", r"Microsoft\WindowsApps\Spotify.exe")
        .is_some_and(|p| std::fs::symlink_metadata(p).is_ok());
    desktop || store
}

/// Spotify's URI scheme brings it forward, or starts it. Without Spotify,
/// its download page.
pub fn open() -> bool {
    let running = SHARED.lock().unwrap().state.running;
    if running || installed() {
        crate::platform::open_url("spotify:");
        return true;
    }
    crate::platform::open_url(DOWNLOAD_URL);
    false
}
