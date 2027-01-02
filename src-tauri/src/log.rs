// Small append-only log at %LOCALAPPDATA%\Nubo\nubo.log (Windows) or
// ~/.local/share/nubo/nubo.log (Linux) — the equivalent of nbLog() in
// HookServer.swift. Nothing leaves the machine.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::{platform, settings};

/// Past this the log becomes nubo.log.1 (the one before it goes) and a new one starts.
const MAX_BYTES: u64 = 1_000_000;

/// The folder was made private in this run. Doing it for every line rewrote its
/// permissions (on Windows the whole ACL) thousands of times a week.
static PRIVATE: AtomicBool = AtomicBool::new(false);

pub fn line(message: impl AsRef<str>) {
    // Tests must never write to the real one.
    if cfg!(test) {
        eprintln!("{}", message.as_ref());
        return;
    }
    let t = platform::local_time();
    let stamp = format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        t.year, t.month, t.day, t.hour, t.minute, t.second
    );
    write_line(&settings::local_dir(), &format!("{stamp} {}", message.as_ref()), &PRIVATE, platform::ensure_private_dir);
}

/// Makes `dir` private the first time only, and again if it went away (the
/// file can then not be opened): it is never written to unprotected.
fn write_line(dir: &Path, text: &str, private: &AtomicBool, make_private: impl Fn(&Path) -> std::io::Result<()>) {
    let path = dir.join("nubo.log");
    for _ in 0..2 {
        if !private.load(Ordering::Relaxed) {
            if make_private(dir).is_err() {
                return;
            }
            private.store(true, Ordering::Relaxed);
        }
        match append(&path, text) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => private.store(false, Ordering::Relaxed),
            _ => return,
        }
    }
}

/// How an [`event`] went. Only `Error` is a failure worth counting; `Warn` is something that did not work but that
/// Nubo gets by without (an option Windows does not offer, a retry).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Ok,
    Warn,
    Error,
}

impl Level {
    fn word(self) -> &'static str {
        match self {
            Level::Ok => "ok",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

/// One line in a shape that can be counted: `<area>.<code> ok|warn|error key=value …`. `area`, `code` and the keys are
/// fixed words of the code; a value with a space, a quote or an `=` goes in quotes.
pub fn event(area: &str, level: Level, code: &str, fields: &[(&str, &dyn std::fmt::Display)]) {
    line(event_line(area, level, code, fields));
}

/// A lowercase word: letters, digits and `_`, starting with a letter.
fn is_word(word: &str) -> bool {
    word.starts_with(|c: char| c.is_ascii_lowercase())
        && word.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn event_line(area: &str, level: Level, code: &str, fields: &[(&str, &dyn std::fmt::Display)]) -> String {
    // A name the code got wrong still leaves a line that can be counted, and says so.
    let word = |name: &str| if is_word(name) { name.to_string() } else { "invalid".to_string() };
    let mut text = format!("{}.{} {}", word(area), word(code), level.word());
    for (key, value) in fields {
        text.push(' ');
        text.push_str(&word(key));
        text.push('=');
        text.push_str(&field_value(&value.to_string()));
    }
    text
}

/// One line, cut at 300 characters; quoted when it would not read as one token.
fn field_value(value: &str) -> String {
    let value: String = value.chars().take(300).map(|c| if c.is_control() { ' ' } else { c }).collect();
    if !value.is_empty() && !value.contains(|c: char| c.is_whitespace() || c == '"' || c == '=' || c == '\\') {
        return value;
    }
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// A line the island sent, as it goes to the log: an event line as it is (see bridge.ts `event`), any other text as
/// `ui.unknown`, so it can still be counted.
pub fn ui_line(message: &str) -> String {
    if is_event_line(message) {
        message.to_string()
    } else {
        event_line("ui", Level::Warn, "unknown", &[("text", &message)])
    }
}

/// Whether `text` is an event line as [`event`] writes it (the date and time left out).
pub fn is_event_line(text: &str) -> bool {
    let Some((name, rest)) = text.split_once(' ') else { return false };
    let Some((area, code)) = name.split_once('.') else { return false };
    if !is_word(area) || !is_word(code) {
        return false;
    }
    let (level, mut rest) = rest.split_once(' ').unwrap_or((rest, ""));
    if !["ok", "warn", "error"].contains(&level) {
        return false;
    }
    while !rest.is_empty() {
        let Some((key, after)) = rest.split_once('=') else { return false };
        if !is_word(key) {
            return false;
        }
        let end = if let Some(quoted) = after.strip_prefix('"') {
            let mut escaped = false;
            let Some(close) = quoted.char_indices().find_map(|(i, c)| {
                let close = !escaped && c == '"';
                escaped = !escaped && c == '\\';
                close.then_some(i)
            }) else { return false };
            close + 2
        } else {
            after.find(' ').unwrap_or(after.len())
        };
        if end == 0 {
            return false;
        }
        rest = match &after[end..] {
            "" => "",
            more => match more.strip_prefix(' ') {
                Some(next) if !next.is_empty() => next,
                _ => return false,
            },
        };
    }
    true
}

fn append(path: &Path, text: &str) -> std::io::Result<()> {
    // Keep it from growing forever without losing what just happened. A rename that fails (another program holds the
    // file) loses nothing: the line goes to the same file and the next one tries again.
    if std::fs::metadata(path).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("log.1"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    // Readable by us only, like the macOS log.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    writeln!(file, "{text}")
}

/// Writes where Nubo fell before it closes: the release build aborts on a panic and would leave no trace.
pub fn record_panics() {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        line(panic_line(info));
        before(info);
    }));
}

/// The file, the line and a message only when it is a fixed text of the code: a composed one can carry what was being
/// handled (an email, a dictation), and that never goes to the log.
fn panic_line(info: &std::panic::PanicHookInfo) -> String {
    let place = info.location().map_or_else(|| "unknown".into(), |l| format!("{}:{}", short_path(l.file()), l.line()));
    match info.payload().downcast_ref::<&'static str>() {
        Some(text) => format!("panic at {place}: {text}"),
        None => format!("panic at {place} (details left out: they can carry personal text)"),
    }
}

/// A library's path without the folder of whoever built Nubo: `…/registry/src/index-…/serde-1.0/src/x.rs` → `serde-1.0/src/x.rs`.
fn short_path(file: &str) -> String {
    let file = file.replace('\\', "/");
    match file.split_once("/registry/src/") {
        Some((_, rest)) => rest.split_once('/').map_or(rest, |(_, rest)| rest).to_string(),
        None => file,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn a_full_log_is_kept_beside_the_new_one() {
        let dir = std::env::temp_dir().join(format!("nubo-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (log, old) = (dir.join("nubo.log"), dir.join("nubo.log.1"));

        append(&log, "first").unwrap();
        append(&log, "second").unwrap();
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "first\nsecond\n");
        assert!(!old.exists(), "a small log stays where it is");

        std::fs::write(&old, "older").unwrap();
        let full = "x".repeat(MAX_BYTES as usize + 1);
        std::fs::write(&log, &full).unwrap();
        append(&log, "after").unwrap();
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "after\n");
        assert_eq!(std::fs::read_to_string(&old).unwrap(), full, "what came before is still there");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_folder_is_made_private_once_and_again_only_if_it_went_away() {
        let dir = std::env::temp_dir().join(format!("nubo-log-private-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (private, made) = (AtomicBool::new(false), Mutex::new(0));
        let make = |d: &Path| {
            *made.lock().unwrap() += 1;
            std::fs::create_dir_all(d)
        };
        for text in ["one", "two", "three"] {
            write_line(&dir, text, &private, make);
        }
        assert_eq!(*made.lock().unwrap(), 1, "once for the whole run");
        assert_eq!(std::fs::read_to_string(dir.join("nubo.log")).unwrap(), "one\ntwo\nthree\n");

        std::fs::remove_dir_all(&dir).unwrap();
        write_line(&dir, "four", &private, make);
        assert_eq!(*made.lock().unwrap(), 2, "a folder that went away is made again, private");
        assert_eq!(std::fs::read_to_string(dir.join("nubo.log")).unwrap(), "four\n");

        // A folder that cannot be made private is not written to, and is tried again.
        let refused = AtomicBool::new(false);
        let other = dir.join("refused");
        write_line(&other, "five", &refused, |_| Err(std::io::ErrorKind::PermissionDenied.into()));
        assert!(!other.exists());
        assert!(!refused.load(Ordering::Relaxed));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_panic_is_told_by_its_place_and_never_by_personal_text() {
        const NAME: &str = "panic-line-test";
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (before, kept) = (std::panic::take_hook(), Arc::clone(&seen));
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().name() == Some(NAME) {
                kept.lock().unwrap().push(panic_line(info));
            } else {
                before(info);
            }
        }));
        let fall = |f: fn()| {
            let _ = std::thread::Builder::new().name(NAME.into()).spawn(f).unwrap().join();
        };
        fall(|| panic!("no window"));
        fall(|| {
            Err::<(), _>("Dear Ana".to_string()).unwrap();
        });
        let seen = seen.lock().unwrap();
        assert!(seen[0].contains("log.rs:") && seen[0].ends_with(": no window"), "{}", seen[0]);
        assert!(seen[1].contains("log.rs:") && !seen[1].contains("Ana"), "{}", seen[1]);
    }

    #[test]
    fn an_event_reads_as_area_code_level_and_fields() {
        assert_eq!(event_line("island", Level::Ok, "border_suppressed", &[]), "island.border_suppressed ok");
        let line = event_line("island", Level::Warn, "size_mismatch", &[("wanted", &"800x600"), ("scale", &1.5)]);
        assert_eq!(line, "island.size_mismatch warn wanted=800x600 scale=1.5");
        let line = event_line("audio", Level::Error, "stream", &[("err", &"device \"Mic\" gone\nnow")]);
        assert_eq!(line, r#"audio.stream error err="device \"Mic\" gone now""#);
        assert_eq!(event_line("Island", Level::Ok, "x y", &[("a b", &1)]), "invalid.invalid ok invalid=1");
        assert_eq!(event_line("ui", Level::Warn, "unknown", &[("text", &"")]), r#"ui.unknown warn text="""#);
    }

    #[test]
    fn only_event_lines_pass_the_check() {
        for good in [
            "island.boot ok",
            "permission.released ok id=12-3 reason=settled",
            r#"audio.stream error err="a \"b\" c""#,
            r#"ui.unknown warn text="""#,
        ] {
            assert!(is_event_line(good), "{good}");
        }
        for bad in [
            "island: native window border suppressed",
            "audio: device gone",
            "window size mismatch: wanted 1x1",
            "ui  island boot: begin",
            "island.boot fine",
            "island.boot ok id",
            "island.boot ok id=",
            r#"island.boot ok err="open"#,
            r#"island.boot ok err="a"b"#,
            "island.boot ok Id=1",
            "Island.boot ok",
        ] {
            assert!(!is_event_line(bad), "{bad}");
        }
        // Whatever `event` writes passes.
        let odd: &[(&str, &dyn std::fmt::Display)] = &[("err", &"x=1 \"q\" \\ end"), ("n", &-3)];
        assert!(is_event_line(&event_line("a", Level::Warn, "b", odd)));
    }

    #[test]
    fn what_the_island_sends_is_an_event_or_ui_unknown() {
        assert_eq!(ui_line("island.boot_ready ok"), "island.boot_ready ok");
        assert_eq!(ui_line("island boot: begin"), r#"ui.unknown warn text="island boot: begin""#);
        assert!(is_event_line(&ui_line("island.boot ok broken=\"")));
    }

    /// The areas these lines moved to `event` must not come back as free text.
    #[test]
    fn migrated_areas_are_written_as_events() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![dir];
        let mut offenders = Vec::new();
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                if path.extension().is_none_or(|e| e != "rs") || path.ends_with("log.rs") {
                    continue;
                }
                let text = std::fs::read_to_string(&path).unwrap();
                for (n, line) in text.lines().enumerate() {
                    let old = ["line(\"island:", "line(format!(\"island:", "line(format!(\"audio:", "line(\"audio:",
                        "\"window size mismatch", "released without a decision\"", "not shown — terminal"];
                    if old.iter().any(|o| line.contains(o)) {
                        offenders.push(format!("{}:{}", path.display(), n + 1));
                    }
                }
            }
        }
        assert!(offenders.is_empty(), "free-text log lines left: {offenders:?}");
    }

    #[test]
    fn a_library_is_named_without_the_builders_folder() {
        assert_eq!(short_path(r"C:\Users\me\.cargo\registry\src\index-1\serde-1.0.0\src\de.rs"), "serde-1.0.0/src/de.rs");
        assert_eq!(short_path(r"src-tauri\src\pipe.rs"), "src-tauri/src/pipe.rs");
    }
}
