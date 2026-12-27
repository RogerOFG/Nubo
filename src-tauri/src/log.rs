// Small append-only log at %LOCALAPPDATA%\Nubo\nubo.log (Windows) or
// ~/.local/share/nubo/nubo.log (Linux) — the equivalent of nbLog() in
// HookServer.swift. Nothing leaves the machine.

use std::io::Write;
use std::path::Path;

use crate::{platform, settings};

/// Past this the log becomes nubo.log.1 (the one before it goes) and a new one starts.
const MAX_BYTES: u64 = 1_000_000;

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
    let dir = settings::local_dir();
    if platform::ensure_private_dir(&dir).is_err() {
        return;
    }
    append(&dir.join("nubo.log"), &format!("{stamp} {}", message.as_ref()));
}

fn append(path: &Path, text: &str) {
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
    if let Ok(mut file) = options.open(path) {
        let _ = writeln!(file, "{text}");
    }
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

        append(&log, "first");
        append(&log, "second");
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "first\nsecond\n");
        assert!(!old.exists(), "a small log stays where it is");

        std::fs::write(&old, "older").unwrap();
        let full = "x".repeat(MAX_BYTES as usize + 1);
        std::fs::write(&log, &full).unwrap();
        append(&log, "after");
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "after\n");
        assert_eq!(std::fs::read_to_string(&old).unwrap(), full, "what came before is still there");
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
    fn a_library_is_named_without_the_builders_folder() {
        assert_eq!(short_path(r"C:\Users\me\.cargo\registry\src\index-1\serde-1.0.0\src\de.rs"), "serde-1.0.0/src/de.rs");
        assert_eq!(short_path(r"src-tauri\src\pipe.rs"), "src-tauri/src/pipe.rs");
    }
}
