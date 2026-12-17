// Portable configuration only: no credentials, endpoint bindings, recordings,
// histories or permissions. Imports are applied before any live controllers
// start, with a recovery journal so interrupted writes can be rolled back.
use std::{collections::BTreeMap, path::{Path, PathBuf}, sync::atomic::{AtomicBool, Ordering}};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, State, WebviewWindow};
use crate::settings::Settings;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const FORMAT: &str = "nubo-configuration";
const PENDING: &str = "configuration.pending.json";
const JOURNAL: &str = "configuration.recovery.json";
const BEFORE: &str = "configuration.before-import.json";
static RESTORED: AtomicBool = AtomicBool::new(false);
static FAILED: AtomicBool = AtomicBool::new(false);
const SETTINGS: &[&str] = &[
    "notificationFilter", "notificationUnread",
    "soundEnabled", "soundVolume", "autoCloseInterval", "compactIdleSeconds",
    "closedOpacity", "openOnHover", "alertsFromAllPills", "absenceInterval",
    "activeIntegrations", "mainPill", "islandDock", "model", "showPlanInNotch",
    "showPlanInCompactIsland", "showCodexPlanInNotch", "chatProvider",
    "chatModels", "chatSubscriptions", "shortcuts", "nuboOutfit", "pillOutfits",
    "pillColors", "language", "launchTerminal", "showClock", "closedIsland",
];
const FLOW: &[&str] = &[
    "key", "keyCombo", "edge", "hidePill", "defaultStyle", "summaryEngine",
    "openAtLaunch", "muteOthers", "voiceOutput", "voiceGender", "oneTapHandsFree",
];
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Backup {
    format: String,
    version: u32,
    app_version: String,
    created_at: u64,
    files: BTreeMap<String, Value>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    app_version: String,
    settings: usize,
    tasks: usize,
    notes: usize,
    snippets: usize,
    dictation: bool,
}
#[derive(Serialize, Deserialize)]
struct Recovery { files: BTreeMap<String, Option<Vec<u8>>> }

fn roots() -> (PathBuf, PathBuf) {
    (crate::settings::config_dir(), crate::flow::store::Store::folder())
}
fn target(config: &Path, flow: &Path, key: &str) -> Result<PathBuf, String> {
    match key {
        "settings" => Ok(config.join("settings.json")),
        "todo" => Ok(config.join("todo.json")),
        "snippets" => Ok(config.join("snippets.json")),
        "dictationPreferences" => Ok(flow.join("prefs.json")),
        "dictionary" => Ok(flow.join("words.json")),
        "dictationSnippets" => Ok(flow.join("snippets.json")),
        "styles" => Ok(flow.join("styles.json")),
        _ => Err("Unknown backup section.".into()),
    }
}
fn portable(value: Value, keys: &[&str]) -> Value {
    let map = value.as_object().cloned().unwrap_or_default();
    Value::Object(map.into_iter().filter(|(k, _)| keys.contains(&k.as_str())).collect())
}
fn merge(current: Value, picked: &Value, keys: &[&str]) -> Result<Value, String> {
    let imported = picked.as_object().ok_or("Invalid preferences.")?;
    if imported.keys().any(|k| !keys.contains(&k.as_str())) { return Err("Unsupported preference in backup.".into()); }
    let mut map = current.as_object().cloned().ok_or("Invalid current preferences.")?;
    map.extend(imported.clone());
    Ok(Value::Object(map))
}
fn validate_settings(value: Value) -> Result<Settings, String> {
    let settings: Settings = serde_json::from_value(value).map_err(|_| "Invalid configuration.".to_string())?;
    if !["all","agents","reminders","updates","integrations","nubo"].contains(&settings.notification_filter.as_str()) {
        return Err("Invalid notification filter.".into());
    }
    if !(0.0..=1.0).contains(&settings.sound_volume)
        || !(1.0..=120.0).contains(&settings.auto_close_interval)
        || !(1..=600).contains(&settings.compact_idle_seconds)
        || !(0..=100).contains(&settings.closed_opacity)
        || !settings.absence_interval.is_finite() || !(0.0..=86400.0).contains(&settings.absence_interval)
        || !settings.island_dock.offset.is_finite() || !(0.0..=1.0).contains(&settings.island_dock.offset)
        || settings.active_integrations.len() > 32 {
        return Err("Configuration value outside its supported range.".into());
    }
    Ok(settings)
}
fn normalize(mut backup: Backup) -> Result<Backup, String> {
    if backup.format != FORMAT || backup.version != 1 || backup.app_version.len() > 40
        || !backup.files.contains_key("settings") { return Err("Not a supported Nubo configuration backup.".into()); }
    for (key, value) in &mut backup.files {
        target(Path::new("."), Path::new("."), key)?;
        *value = match key.as_str() {
            "settings" => {
                let merged = merge(serde_json::to_value(Settings::default()).unwrap(), value, SETTINGS)?;
                let clean = validate_settings(merged)?;
                portable(serde_json::to_value(clean).unwrap(), SETTINGS)
            }
            "todo" => {
                let data: crate::todo::Todo = serde_json::from_value(value.clone()).map_err(|_| "Invalid tasks or notes.")?;
                if data.tasks.len() > 200 || data.notes.len() > 200 { return Err("Too many tasks or notes.".into()); }
                serde_json::to_value(crate::todo::clean(data)).unwrap()
            }
            "snippets" => {
                let items: Vec<crate::snippets::Snippet> = serde_json::from_value(value.clone()).map_err(|_| "Invalid quick texts.")?;
                if items.len() > 60 { return Err("Too many quick texts.".into()); }
                serde_json::to_value(crate::snippets::clean(items)).unwrap()
            }
            "dictationPreferences" => {
                let merged = merge(serde_json::to_value(crate::flow::store::Prefs::default()).unwrap(), value, FLOW)?;
                let prefs: crate::flow::store::Prefs = serde_json::from_value(merged).map_err(|_| "Invalid dictation preferences.")?;
                portable(serde_json::to_value(prefs).unwrap(), FLOW)
            }
            "dictionary" => {
                let words: crate::flow::store::Words = serde_json::from_value(value.clone()).map_err(|_| "Invalid dictionary.")?;
                if words.words.len() > 5000 || words.replacements.len() > 5000 { return Err("Dictionary is too large.".into()); }
                serde_json::to_value(words).unwrap()
            }
            "dictationSnippets" => {
                let snippets: Vec<crate::flow::text::Snippet> = serde_json::from_value(value.clone()).map_err(|_| "Invalid dictation snippets.")?;
                if snippets.len() > 1000 { return Err("Too many dictation snippets.".into()); }
                serde_json::to_value(snippets).unwrap()
            }
            "styles" => {
                let styles: Vec<crate::flow::store::AppStyle> = serde_json::from_value(value.clone()).map_err(|_| "Invalid styles.")?;
                if styles.len() > 1000 { return Err("Too many styles.".into()); }
                serde_json::to_value(styles).unwrap()
            }
            _ => unreachable!(),
        };
    }
    Ok(backup)
}
fn parse(text: &str) -> Result<Backup, String> {
    if text.len() > MAX_BYTES { return Err("Backup exceeds 8 MB.".into()); }
    let data = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| "Invalid backup file.".to_string())?;
    normalize(data)
}
fn check_regular(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => Err("Configuration target is not a regular file.".into()),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    check_regular(path)?;
    let parent = path.parent().ok_or("No backup directory.")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = path.with_extension(format!("nubo-{}.tmp", crate::flow::text::new_id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temp).map_err(|e| e.to_string())?;
    let result = (|| {
        use std::io::Write;
        file.write_all(bytes).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|e| e.to_string())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temp); }
    result
}
fn capture(config: &Path, flow: &Path, current: &Settings) -> Result<Backup, String> {
    let mut files = BTreeMap::new();
    files.insert("settings".into(), portable(serde_json::to_value(current).unwrap(), SETTINGS));
    files.insert("todo".into(), serde_json::to_value(crate::todo::Todo::default()).unwrap());
    files.insert("snippets".into(), serde_json::json!([]));
    for key in ["todo", "snippets", "dictationPreferences", "dictionary", "dictationSnippets", "styles"] {
        let path = target(config, flow, key)?;
        if path.exists() {
            check_regular(&path)?;
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            if bytes.len() > MAX_BYTES { return Err("Configuration section exceeds 8 MB.".into()); }
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| "A configuration section could not be read.")?;
            files.insert(key.into(), if key == "dictationPreferences" { portable(value, FLOW) } else { value });
        }
    }
    normalize(Backup { format: FORMAT.into(), version: 1, app_version: env!("CARGO_PKG_VERSION").into(),
        created_at: crate::flow::store::now_ms() / 1000, files })
}
fn summary(backup: &Backup) -> Preview {
    let count = |key: &str| backup.files.get(key).and_then(Value::as_array).map_or(0, Vec::len);
    let todo = backup.files.get("todo");
    Preview {
        app_version: backup.app_version.clone(),
        settings: backup.files["settings"].as_object().map_or(0, Map::len),
        snippets: count("snippets"),
        tasks: todo.and_then(|v| v.get("tasks")).and_then(Value::as_array).map_or(0, Vec::len),
        notes: todo.and_then(|v| v.get("notes")).and_then(Value::as_array).map_or(0, Vec::len),
        dictation: backup.files.contains_key("dictationPreferences"),
    }
}
fn read_value(path: &Path, default: Value) -> Result<Value, String> {
    check_regular(path)?;
    if !path.exists() { return Ok(default); }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES { return Err("Current configuration exceeds 8 MB.".into()); }
    serde_json::from_slice(&bytes).map_err(|_| "Current configuration is invalid; import was not applied.".into())
}
fn recover(config: &Path, flow: &Path, recovery: &Recovery) -> Result<(), String> {
    for (key, bytes) in &recovery.files {
        let path = target(config, flow, key)?;
        if let Some(bytes) = bytes { atomic_write(&path, bytes)?; }
        else if path.exists() { check_regular(&path)?; std::fs::remove_file(&path).map_err(|e| e.to_string())?; }
    }
    Ok(())
}
fn apply_at(config: &Path, flow: &Path) -> Result<bool, String> {
    let pending = config.join(PENDING);
    let journal = config.join(JOURNAL);
    if journal.exists() {
        check_regular(&journal)?;
        let bytes = std::fs::read(&journal).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_BYTES * 8 { return Err("Recovery journal is too large.".into()); }
        let recovery: Recovery = serde_json::from_slice(&bytes).map_err(|_| "Invalid recovery journal.")?;
        recover(config, flow, &recovery)?;
        std::fs::remove_file(&journal).map_err(|e| e.to_string())?;
    }
    if !pending.exists() { return Ok(false); }
    crate::platform::ensure_private_dir(config).map_err(|e| e.to_string())?;
    crate::platform::ensure_private_dir(flow).map_err(|e| e.to_string())?;
    check_regular(&pending)?;
    let text = std::fs::read_to_string(&pending).map_err(|e| e.to_string())?;
    let backup = parse(&text)?;
    let current: Settings = serde_json::from_value(read_value(&config.join("settings.json"), serde_json::to_value(Settings::default()).unwrap())?)
        .map_err(|_| "Current configuration is invalid.")?;
    let before = capture(config, flow, &current)?;
    let mut writes = BTreeMap::new();
    let mut old = BTreeMap::new();
    let mut old_size = 0;
    for (key, value) in &backup.files {
        let path = target(config, flow, key)?;
        check_regular(&path)?;
        let bytes = if path.exists() { Some(std::fs::read(&path).map_err(|e| e.to_string())?) } else { None };
        old_size += bytes.as_ref().map_or(0, Vec::len);
        if old_size > MAX_BYTES { return Err("Existing configuration is too large to back up safely.".into()); }
        old.insert(key.clone(), bytes);
        let value = match key.as_str() {
            "settings" => serde_json::to_value(validate_settings(merge(serde_json::to_value(&current).unwrap(), value, SETTINGS)?)?).unwrap(),
            "dictationPreferences" => {
                let old = read_value(&path, serde_json::to_value(crate::flow::store::Prefs::default()).unwrap())?;
                let merged = merge(old, value, FLOW)?;
                let prefs: crate::flow::store::Prefs = serde_json::from_value(merged).map_err(|_| "Invalid dictation preferences.")?;
                serde_json::to_value(prefs).unwrap()
            }
            _ => value.clone(),
        };
        writes.insert(key.clone(), serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?);
    }
    atomic_write(&config.join(BEFORE), &serde_json::to_vec_pretty(&before).map_err(|e| e.to_string())?)?;
    let recovery = Recovery { files: old };
    atomic_write(&journal, &serde_json::to_vec(&recovery).map_err(|e| e.to_string())?)?;
    for (key, bytes) in writes {
        if let Err(error) = atomic_write(&target(config, flow, &key)?, &bytes) {
            recover(config, flow, &recovery)?;
            std::fs::remove_file(&journal).map_err(|e| e.to_string())?;
            std::fs::rename(&pending, config.join("configuration.failed.json")).map_err(|e| e.to_string())?;
            return Err(error);
        }
    }
    std::fs::remove_file(&journal).map_err(|e| e.to_string())?;
    std::fs::remove_file(&pending).map_err(|e| e.to_string())?;
    Ok(true)
}
pub fn apply_pending() -> bool {
    let (config, flow) = roots();
    match apply_at(&config, &flow) {
        Ok(restored) => { RESTORED.store(restored, Ordering::Relaxed); restored }
        Err(error) => { FAILED.store(true, Ordering::Relaxed); crate::log::line(format!("configuration import: {error}")); false }
    }
}
#[tauri::command]
pub fn configuration_status(window: WebviewWindow) -> Result<String, String> {
    crate::require_settings_window(&window)?;
    Ok(if FAILED.load(Ordering::Relaxed) { "restore-error" } else if RESTORED.load(Ordering::Relaxed) { "restored" } else { "" }.into())
}
#[tauri::command]
pub async fn configuration_preview(window: WebviewWindow, text: String) -> Result<Preview, String> {
    crate::require_settings_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || parse(&text).map(|backup| summary(&backup))).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn configuration_import(window: WebviewWindow, text: String) -> Result<(), String> {
    crate::require_settings_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let backup = parse(&text)?;
        let (config, _) = roots();
        crate::platform::ensure_private_dir(&config).map_err(|e| e.to_string())?;
        atomic_write(&config.join(PENDING), &serde_json::to_vec_pretty(&backup).map_err(|e| e.to_string())?)
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn configuration_restart(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    crate::require_settings_window(&window)?;
    app.restart()
}
#[tauri::command]
pub async fn configuration_export(window: WebviewWindow, shared: State<'_, crate::Shared>) -> Result<Option<String>, String> {
    crate::require_settings_window(&window)?;
    let settings = shared.settings.lock().unwrap().clone();
    let content = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let (config, flow) = roots();
        let backup = capture(&config, &flow, &settings)?;
        let bytes = serde_json::to_vec_pretty(&backup).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_BYTES { return Err("Backup exceeds 8 MB.".into()); }
        Ok(bytes)
    }).await.map_err(|e| e.to_string())??;
    #[cfg(windows)]
    let selected = {
        let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        crate::notes::export::choose_json_path(owner, "Nubo-configuration.json".into()).await?
    };
    #[cfg(not(windows))]
    let selected = {
        let home = crate::platform::home_dir();
        let dir = if home.join("Documents").is_dir() { home.join("Documents") } else { home };
        let name = format!("Nubo-configuration-{}.json", crate::flow::store::now_ms());
        Some(dir.join(name))
    };
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = selected else { return Ok(None) };
        atomic_write(&path, &content)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scratch() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("nubo-config-test-{}", crate::flow::text::new_id()));
        (root.join("config"), root.join("Flow"))
    }
    fn backup() -> Backup {
        let mut files = BTreeMap::new();
        files.insert("settings".into(), portable(serde_json::to_value(Settings::default()).unwrap(), SETTINGS));
        Backup { format: FORMAT.into(), version: 1, app_version: "0.5.16".into(), created_at: 42, files }
    }
    #[test]
    fn export_and_import_exclude_credentials_endpoints_and_device_permissions() {
        let mut current = Settings::default();
        current.custom_url = "https://private.example/token".into();
        current.phone_link = true;
        current.autostart = true;
        current.agy_approvals_enabled = true;
        let value = portable(serde_json::to_value(&current).unwrap(), SETTINGS);
        for forbidden in ["customUrl", "ollamaUrl", "lmstudioUrl", "phoneLink", "autostart", "agyApprovalsEnabled", "hooksInstalled"] {
            assert!(value.get(forbidden).is_none(), "{forbidden}");
            let mut bad = backup();
            bad.files.get_mut("settings").unwrap().as_object_mut().unwrap().insert(forbidden.into(), Value::Bool(true));
            assert!(normalize(bad).is_err());
        }
        assert!(!serde_json::to_string(&value).unwrap().contains("private.example"));
    }
    #[test]
    fn invalid_format_versions_paths_and_values_are_rejected() {
        assert!(parse("not json").is_err());
        assert!(parse(&" ".repeat(MAX_BYTES + 1)).is_err());
        let mut future = backup(); future.version = 2;
        assert!(normalize(future).is_err());
        let mut traversal = backup(); traversal.files.insert("../outside".into(), Value::Null);
        assert!(normalize(traversal).is_err());
        let mut invalid = backup();
        invalid.files.get_mut("settings").unwrap()["soundVolume"] = serde_json::json!(500);
        assert!(normalize(invalid).is_err());
        let mut mic = backup();
        mic.files.insert("dictationPreferences".into(), serde_json::json!({"enabled":true,"voice":true}));
        assert!(normalize(mic).is_err());
    }
    #[test]
    fn restores_portable_preferences_and_lists_but_keeps_local_permissions() {
        let (config, flow) = scratch();
        let mut old = Settings::default();
        old.custom_url = "https://this-computer.example/v1".into();
        old.phone_link = true;
        atomic_write(&config.join("settings.json"), &serde_json::to_vec(&old).unwrap()).unwrap();
        let mut prefs = crate::flow::store::Prefs::default();
        prefs.enabled = true; prefs.voice = true; prefs.mic = "Local microphone".into();
        atomic_write(&flow.join("prefs.json"), &serde_json::to_vec(&prefs).unwrap()).unwrap();
        let mut next = backup();
        next.files.get_mut("settings").unwrap()["soundVolume"] = serde_json::json!(0.8);
        next.files.get_mut("settings").unwrap()["pillOutfits"] = serde_json::json!({"agent_codex":"headphones"});
        next.files.insert("snippets".into(), serde_json::json!([{"id":"one","label":"Café","text":"Hola 世界"}]));
        next.files.insert("todo".into(), serde_json::json!({"tasks":[{"id":"t","title":"Entrega","time":"10:45"}],"notes":[{"id":"n","title":"Idea","text":"Mañana"}]}));
        next.files.insert("dictationPreferences".into(), serde_json::json!({"muteOthers":false}));
        let text = serde_json::to_string(&next).unwrap();
        let preview = summary(&parse(&text).unwrap());
        assert_eq!((preview.tasks, preview.notes, preview.snippets), (1,1,1));
        atomic_write(&config.join(PENDING), text.as_bytes()).unwrap();
        assert!(apply_at(&config, &flow).unwrap());
        let saved: Settings = serde_json::from_slice(&std::fs::read(config.join("settings.json")).unwrap()).unwrap();
        assert_eq!(saved.sound_volume, 0.8);
        assert_eq!(saved.pill_outfits["agent_codex"], "headphones");
        assert_eq!(saved.custom_url, old.custom_url);
        assert!(saved.phone_link);
        let saved: crate::flow::store::Prefs = serde_json::from_slice(&std::fs::read(flow.join("prefs.json")).unwrap()).unwrap();
        assert!(saved.enabled && saved.voice);
        assert_eq!(saved.mic, "Local microphone");
        assert!(!saved.mute_others);
        assert!(std::fs::read_to_string(config.join("snippets.json")).unwrap().contains("Hola 世界"));
        let previous = parse(&std::fs::read_to_string(config.join(BEFORE)).unwrap()).unwrap();
        assert_eq!(previous.files["settings"]["soundVolume"], 0.12);
        assert!(!config.join(PENDING).exists());
        assert!(!config.join(JOURNAL).exists());
        std::fs::remove_dir_all(config.parent().unwrap()).unwrap();
    }
    #[test]
    fn interrupted_import_recovers_original_bytes_before_starting_controllers() {
        let (config, flow) = scratch();
        let original = br#"{"soundVolume":0.33}"#.to_vec();
        atomic_write(&config.join("settings.json"), b"partial write").unwrap();
        atomic_write(&config.join("snippets.json"), b"new content").unwrap();
        let recovery = Recovery { files: BTreeMap::from([
            ("settings".into(), Some(original.clone())),
            ("snippets".into(), None),
        ]) };
        atomic_write(&config.join(JOURNAL), &serde_json::to_vec(&recovery).unwrap()).unwrap();
        assert!(!apply_at(&config, &flow).unwrap());
        assert_eq!(std::fs::read(config.join("settings.json")).unwrap(), original);
        assert!(!config.join("snippets.json").exists());
        assert!(!config.join(JOURNAL).exists());
        std::fs::remove_dir_all(config.parent().unwrap()).unwrap();
    }
    #[test]
    fn invalid_destinations_and_invalid_backups_never_replace_existing_settings() {
        let (config, flow) = scratch();
        let original = serde_json::to_vec(&Settings::default()).unwrap();
        atomic_write(&config.join("settings.json"), &original).unwrap();
        let mut bad = backup();
        bad.files.insert("snippets".into(), serde_json::json!([]));
        std::fs::create_dir_all(config.join("snippets.json")).unwrap();
        atomic_write(&config.join(PENDING), &serde_json::to_vec(&bad).unwrap()).unwrap();
        assert!(apply_at(&config, &flow).is_err());
        assert_eq!(std::fs::read(config.join("settings.json")).unwrap(), original);
        std::fs::remove_dir_all(config.parent().unwrap()).unwrap();
    }
}
