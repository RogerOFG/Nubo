// API keys live in the Windows Credential Manager or, on Linux, the Secret
// Service (GNOME Keyring, KWallet) — never on disk and never in the front end — the island can only ask whether a key is present.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use keyring::Entry;

const SERVICE: &str = "io.github.rogerofg.nubo";

/// Every key Nubo may store. Anything outside this list is refused.
pub const KNOWN_KEYS: &[&str] = &[
    "anthropic-api-key",
    "openai-api-key",
    "google-api-key",
    "openrouter-api-key",
    "openai-compatible-key",
    "n8n-url",
    "n8n-api-key",
    "vercel-token",
    "github-token",
    "gitlab-url",
    "gitlab-token",
    "gitea-url",
    "gitea-token",
    "stripe-api-key",
    "resend-api-key",
    "notion-api-key",
    "calcom-api-key",
    // « OK Nubo »'s answers in an ElevenLabs voice.
    "elevenlabs-api-key",
];

fn entry(key: &str) -> Option<Entry> {
    if !KNOWN_KEYS.contains(&key) {
        return None;
    }
    Entry::new(SERVICE, key).ok()
}

/// Whether each key is stored, as last seen. Each Secret Service lookup opens a
/// D-Bus session of its own (tens of milliseconds), and the settings ask about
/// every key on every page: a page switch took seconds. Only presence is kept,
/// never a value, and only what a lookup answered for sure.
static PRESENT: LazyLock<Mutex<HashMap<String, bool>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn remember(key: &str, present: bool) {
    PRESENT.lock().unwrap().insert(key.to_string(), present);
}

pub fn get(key: &str) -> Option<String> {
    match entry(key)?.get_password() {
        Ok(value) if !value.is_empty() => {
            remember(key, true);
            Some(value)
        }
        Ok(_) | Err(keyring::Error::NoEntry) => {
            remember(key, false);
            None
        }
        // A locked or unreachable store says nothing about the key.
        Err(_) => None,
    }
}

/// The platform credential store may block on the OS or Secret Service.
pub async fn get_async(key: &'static str) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || get(key)).await.ok().flatten()
}

pub fn set(key: &str, value: &str) -> Result<(), String> {
    let entry = entry(key).ok_or_else(|| format!("unknown key {key}"))?;
    if value.is_empty() {
        let _ = entry.delete_credential();
        remember(key, false);
        return Ok(());
    }
    entry.set_password(value).map_err(|e| e.to_string())?;
    remember(key, true);
    Ok(())
}

pub fn clear(key: &str) -> Result<(), String> {
    let entry = entry(key).ok_or_else(|| format!("unknown key {key}"))?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {
            remember(key, false);
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

pub fn present(key: &str) -> bool {
    if let Some(&known) = PRESENT.lock().unwrap().get(key) {
        return known;
    }
    get(key).is_some()
}

const SERVER_KEYS: [(&str, &str, Option<&str>); 3] = [
    ("gitlab-url", "gitlab-token", Some("https://gitlab.com")),
    ("gitea-url", "gitea-token", None),
    ("n8n-url", "n8n-api-key", None),
];
static SERVER_CREDENTIALS: Mutex<()> = Mutex::new(());
const SERVER_TOKEN_PREFIX: &str = "nubo-server-token-v1:";

pub fn server_base(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let local = url.host_str().is_some_and(|host| {
        host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
    });
    (url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none()
        && (url.scheme() == "https" || url.scheme() == "http" && local)).then_some(url)
}

fn saved_base(url_key: &str, default: Option<&str>) -> Option<reqwest::Url> {
    server_base(&get(url_key).or_else(|| default.map(str::to_string))?)
}

fn same_base(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.as_str().trim_end_matches('/') == b.as_str().trim_end_matches('/')
}

#[cfg(test)]
#[test]
fn integration_servers_keep_their_security_boundary() {
    let base = server_base("https://git.example/team").unwrap();
    assert!(same_base(&base, &server_base("https://git.example/team/").unwrap()));
    assert!(!same_base(&base, &server_base("https://git.example/other").unwrap()));
    assert!(!same_base(&base, &server_base("https://other.example/team").unwrap()));
    assert!(server_base("http://[::1]:3000/").is_some());
    assert!(server_base("http://git.example/team").is_none());
    assert!(server_base("http://0.0.0.0:3000/").is_none());
}

fn store_server_token(key: &str, base: &reqwest::Url, token: &str) -> Result<(), String> {
    let record = serde_json::to_string(&(base.as_str(), token)).map_err(|e| e.to_string())?;
    set(key, &format!("{SERVER_TOKEN_PREFIX}{record}"))
}

pub fn server_credentials(url_key: &str) -> Option<(reqwest::Url, String)> {
    let _guard = SERVER_CREDENTIALS.lock().unwrap();
    let (_, token_key, default) = SERVER_KEYS.into_iter().find(|(url, _, _)| *url == url_key)?;
    let base = saved_base(url_key, default)?;
    let value = get(token_key)?;
    if let Some(record) = value.strip_prefix(SERVER_TOKEN_PREFIX) {
        let (bound, token): (String, String) = serde_json::from_str(record).ok()?;
        return same_base(&base, &server_base(&bound)?).then_some((base, token));
    }
    // Bind existing tokens to the saved address before their first use.
    store_server_token(token_key, &base, &value).ok()?;
    Some((base, value))
}

pub async fn server_credentials_async(url_key: &'static str) -> Option<(reqwest::Url, String)> {
    tauri::async_runtime::spawn_blocking(move || server_credentials(url_key)).await.ok().flatten()
}

pub fn write_from_settings(key: &str, value: &str) -> Result<(), String> {
    let _guard = SERVER_CREDENTIALS.lock().unwrap();
    for (url_key, token_key, default) in SERVER_KEYS {
        if key == url_key {
            let next = if value.trim().is_empty() {
                default.and_then(server_base)
            } else {
                Some(server_base(value).ok_or("Use HTTPS for remote servers, or HTTP on this computer.")?)
            };
            let previous = saved_base(url_key, default);
            if !matches!((&previous, &next), (Some(a), Some(b)) if same_base(a, b)) {
                clear(token_key)?;
            }
            return if value.trim().is_empty() { clear(key) } else { set(key, value.trim()) };
        }
        if key == token_key && !value.is_empty() {
            let base = saved_base(url_key, default).ok_or("Set a valid server address before saving its credential.")?;
            return store_server_token(key, &base, value);
        }
    }
    if value.is_empty() { clear(key) } else { set(key, value) }
}

/// Looks every key up once, off the main thread, so the settings open on known answers.
pub fn warm_up() {
    std::thread::spawn(|| {
        for key in KNOWN_KEYS {
            let _ = get(key);
        }
    });
}

// ── Entries only Rust reads and writes ───────────────────────────────────────
//
// The phone link's certificate, key and pairing token, the relay's room, end-to-end key and access key,
// and WhatsApp's gateway address, credential and webhook secret.
// They are not in KNOWN_KEYS
// on purpose: the island has `secret_present` / `secret_set` / `secret_clear`
// for those, and none of the three may be reachable from a webview.

/// Every entry of that kind. Anything outside this list is refused.
pub const INTERNAL_KEYS: &[&str] = &[
    "phone-link-cert",
    "phone-link-key",
    "phone-link-token",
    "phone-relay-room",
    "phone-relay-key",
    "phone-relay-access",
    // WhatsApp's gateway address, its credential (GOWA's user:password or OpenWA's API key) and
    // the webhook's signing secret: set from Settings through whatsapp_save_gateway, read by Rust only.
    "whatsapp-url",
    "whatsapp-api-key",
    "whatsapp-managed-gowa-auth",
    "whatsapp-webhook-secret",
];

/// Whether the keystore would accept this key through `get_internal` / `set_internal`.
pub fn is_internal(key: &str) -> bool {
    INTERNAL_KEYS.contains(&key)
}

fn internal_entry(key: &str) -> Result<Entry, String> {
    if !is_internal(key) {
        return Err(format!("unknown key {key}"));
    }
    Entry::new(SERVICE, key).map_err(|e| e.to_string())
}

pub fn get_internal(key: &str) -> Option<String> {
    internal_entry(key).ok()?.get_password().ok().filter(|v| !v.is_empty())
}

pub fn set_internal(key: &str, value: &str) -> Result<(), String> {
    let entry = internal_entry(key)?;
    if value.is_empty() {
        // An empty value means "forget it" (the relay's access key); some keystores refuse an empty password.
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    entry.set_password(value).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_is_answered_from_memory_once_known() {
        remember("calcom-api-key", true);
        assert!(present("calcom-api-key"));
        remember("calcom-api-key", false);
        assert!(!present("calcom-api-key"));
    }

    #[test]
    fn the_phone_links_secrets_cannot_be_reached_from_the_island() {
        // The island's commands go through `get`/`set`/`clear`/`present`, which
        // only know KNOWN_KEYS.
        for key in INTERNAL_KEYS {
            assert!(!KNOWN_KEYS.contains(key), "{key}");
            assert!(entry(key).is_none(), "{key}");
            assert!(set(key, "x").is_err(), "{key}");
            assert!(clear(key).is_err(), "{key}");
            assert!(!present(key), "{key}");
        }
        // And the other way round: a key of the island is not an internal one.
        assert!(set_internal("github-token", "x").is_err());
    }

    /// Windows Credential Manager caps a secret's size. The phone link stores its certificate (about
    /// 600 hex characters) and key there, so prove that a secret of that size round-trips through the
    /// real store. A separate service name: this can never touch a user's real entries.
    #[cfg(windows)]
    #[test]
    fn a_certificate_sized_secret_round_trips_through_credential_manager() {
        let entry = keyring::Entry::new("io.github.rogerofg.nubo.test", "phone-link-size-check").unwrap();
        let big: String = (0..1_200).map(|i| char::from(b"0123456789abcdef"[i % 16])).collect();
        entry.set_password(&big).expect("Credential Manager refused a certificate-sized secret");
        let back = entry.get_password().expect("could not read it back");
        let _ = entry.delete_credential();
        assert_eq!(back, big);
    }
}
