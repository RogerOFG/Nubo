// Synced lyrics for the Spotify pill. The island tries each provider in order.
//
// Only the track's title, artist, album and length leave the machine, and only
// when Settings → Spotify lyrics is on (the page never calls this otherwise).
// src/core/lyrics.ts parses the timed document and keeps it per track.

use std::sync::LazyLock;
use std::time::Duration;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Ceiling for LRCLIB's answer: lyrics are a few kilobytes.
const LIMIT: usize = 512 * 1024;
// Exact release metadata can disambiguate service records whose declared
// duration includes a different intro/outro or padding.
const SAME_ALBUM_TOLERANCE: f64 = 8.0;
const OTHER_ALBUM_TOLERANCE: f64 = 2.0;

const APP_AGENT: &str = concat!("Nubo-Windows/", env!("CARGO_PKG_VERSION"), " (https://github.com/RogerOFG/Nubo)");

/// A service that could not be asked, or did not answer properly. Not the same as one that has no lyrics for the track:
/// only that answer is worth remembering.
#[derive(Debug, PartialEq)]
struct Unanswered;

type Answer<T> = Result<Option<T>, Unanswered>;

/// One client for every query, so a connection already open is used again.
static HTTP: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| http(APP_AGENT));

/// LRC.RED asks for a contact in the agent, so it has a client of its own. None in the builds without one.
static LRC_RED: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    let contact = option_env!("NUBO_LRC_RED_CONTACT").map(str::to_owned)
        .or_else(|| std::env::var("NUBO_LRC_RED_CONTACT").ok())?;
    let contact = contact.trim();
    if !contact.contains('@') || contact.chars().any(char::is_whitespace) || !contact.is_ascii() {
        return None;
    }
    http(&format!(
        "Nubo-Windows/{} (https://github.com/RogerOFG/Nubo; {contact})",
        env!("CARGO_PKG_VERSION")
    ))
});

fn http(agent: &str) -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(agent)
        .build()
        .ok()
}

async fn get_json(client: &reqwest::Client, url: Url) -> Answer<Value> {
    match get_bytes(client, url).await? {
        Some(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| Unanswered),
        None => Ok(None),
    }
}

/// The body, or None when the service says it has nothing there (404).
async fn get_bytes(client: &reqwest::Client, url: Url) -> Answer<Vec<u8>> {
    let response = client.get(url).send().await.map_err(|_| Unanswered)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(Unanswered);
    }
    crate::net::read_capped(response, LIMIT).await.map(Some).map_err(|_| Unanswered)
}

fn synced(v: &Value) -> Option<&str> {
    let text = v.get("syncedLyrics")?.as_str()?.trim();
    (!text.is_empty()).then_some(text)
}

fn same_tag(record: &Value, field: &str, expected: &str) -> bool {
    record.get(field).and_then(Value::as_str).is_some_and(|actual| {
        actual.trim().to_lowercase() == expected.trim().to_lowercase()
    })
}

fn best_lyrics(records: &[Value], title: &str, artist: &str, album: &str, duration: f64) -> Option<String> {
    let known_duration = duration.is_finite() && duration > 0.0;
    let (_, _, record) = records.iter().filter_map(|record| {
        if !same_tag(record, "trackName", title) || !same_tag(record, "artistName", artist) {
            return None;
        }
        let same_album = !album.trim().is_empty() && same_tag(record, "albumName", album);
        let delta = if known_duration {
            let length = record.get("duration")?.as_f64()?;
            let delta = (length - duration).abs();
            let tolerance = if same_album { SAME_ALBUM_TOLERANCE } else { OTHER_ALBUM_TOLERANCE };
            if length <= 0.0 || delta > tolerance {
                return None;
            }
            delta
        } else if same_album {
            0.0
        } else {
            return None;
        };
        Some((!same_album, delta, synced(record)?))
    }).min_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)))?;
    Some(record.to_string())
}

/// The track's synced lyrics (raw LRC), or None when LRCLIB answered that it has none.
///
/// First the signature lookup, then a search ranked by album and duration.
async fn fetch_lrclib(
    client: &reqwest::Client, base: &str, title: &str, artist: &str, album: &str, duration: f64,
) -> Answer<String> {
    let mut get = Url::parse(&format!("{base}/api/get")).map_err(|_| Unanswered)?;
    {
        let mut q = get.query_pairs_mut();
        q.append_pair("track_name", title);
        q.append_pair("artist_name", artist.trim());
        if !album.trim().is_empty() {
            q.append_pair("album_name", album.trim());
        }
        if duration > 0.0 {
            q.append_pair("duration", &(duration.round() as i64).to_string());
        }
    }
    let asked = get_json(client, get).await;
    let failed = asked.is_err();
    let exact = asked.unwrap_or_default();
    let matched = exact.as_ref().and_then(|record| {
        best_lyrics(std::slice::from_ref(record), title, artist, album, duration)
    });
    if matched.is_some() && exact.as_ref().is_some_and(|record| {
        album.trim().is_empty() || same_tag(record, "albumName", album)
    }) {
        return Ok(matched);
    }

    let mut search = Url::parse(&format!("{base}/api/search")).map_err(|_| Unanswered)?;
    {
        let mut q = search.query_pairs_mut();
        q.append_pair("track_name", title);
        q.append_pair("artist_name", artist.trim());
    }
    let (mut results, failed) = match get_json(client, search).await {
        Ok(Some(Value::Array(results))) => (results, failed),
        Ok(None) => (Vec::new(), failed),
        _ => (Vec::new(), true),
    };
    results.extend(exact);
    match best_lyrics(&results, title, artist, album, duration) {
        None if failed => Err(Unanswered),
        found => Ok(found),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LyricProvider {
    Lrclib,
    LrcRed,
    Unison,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricCredit {
    name: String,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedLyrics {
    format: &'static str,
    text: String,
    credits: Vec<LyricCredit>,
}

fn safe_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 &&
        value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn unison_result(data: &Value) -> Option<TimedLyrics> {
    if !matches!(data.get("syncType")?.as_str()?, "linesync" | "richsync")
        || data.get("matchedBy").and_then(Value::as_str) == Some("linked_video")
    {
        return None;
    }
    let format = match data.get("format")?.as_str()? {
        "ttml" => "ttml",
        "lrc" => "lrc",
        _ => return None,
    };
    let video = data.get("videoId")?.as_str()?;
    let submitter = data.get("submitter")?;
    let name = submitter.get("displayName")?.as_str()?.trim();
    let curator = submitter.get("keyId")?.as_str()?;
    if !safe_id(video) || !safe_id(curator) || name.is_empty() {
        return None;
    }
    Some(TimedLyrics {
        format,
        text: data.get("lyrics")?.as_str()?.to_owned(),
        credits: vec![
            LyricCredit { name: "Lyrics from Unison".into(), url: format!("https://unison.betterlyrics.org/song/{video}") },
            LyricCredit { name: name.into(), url: format!("https://unison.betterlyrics.org/curator/{curator}") },
        ],
    })
}

async fn fetch_unison(
    client: &reqwest::Client, title: &str, artist: &str, album: &str, duration: f64,
) -> Answer<TimedLyrics> {
    let mut url = Url::parse("https://unison.betterlyrics.org/lyrics").map_err(|_| Unanswered)?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("song", title).append_pair("artist", artist);
        if !album.is_empty() {
            q.append_pair("album", album);
        }
        if duration > 0.0 {
            q.append_pair("duration", &duration.round().to_string());
        }
    }
    let result = get_json(client, url).await?;
    Ok(result.as_ref().and_then(|r| r.get("data")).filter(|data| same_tag(data, "song", title)).and_then(unison_result))
}

async fn fetch_lrc_red(
    client: &reqwest::Client, title: &str, artist: &str, album: &str, duration: f64,
) -> Answer<TimedLyrics> {
    let mut search = Url::parse("https://lrc.red/search.json").map_err(|_| Unanswered)?;
    search.query_pairs_mut().append_pair("q", &format!("{title} {artist}"));
    let Some(result) = get_json(client, search).await? else { return Ok(None) };
    let Some(isrc) = lrc_red_match(&result, title, artist, album, duration) else { return Ok(None) };
    let source = format!("https://lrc.red/s/{isrc}");
    let url = Url::parse(&format!("{source}.ttml")).map_err(|_| Unanswered)?;
    let Some(bytes) = get_bytes(client, url).await? else { return Ok(None) };
    Ok(Some(TimedLyrics {
        format: "ttml", text: String::from_utf8(bytes).map_err(|_| Unanswered)?,
        credits: vec![LyricCredit { name: "LRC.RED".into(), url: source }],
    }))
}

fn lrc_red_match<'a>(result: &'a Value, title: &str, artist: &str, album: &str, duration: f64) -> Option<&'a str> {
    let (_, _, isrc) = result.get("hits")?.as_array()?.iter().filter_map(|hit| {
        if !same_tag(hit, "title", title) || !same_tag(hit, "artist", artist) {
            return None;
        }
        let isrc = hit.get("isrc")?.as_str()?;
        if isrc.len() != 12 || !isrc.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        let same_album = !album.is_empty() && same_tag(hit, "album", album);
        let delta = if duration > 0.0 {
            let delta = (hit.get("duration")?.as_f64()? - duration).abs();
            if delta > OTHER_ALBUM_TOLERANCE {
                return None;
            }
            delta
        } else if same_album {
            0.0
        } else {
            return None;
        };
        Some((!same_album, delta, isrc))
    }).min_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)))?;
    Some(isrc)
}

/// Fetches a single provider so the island can stop on track changes and skip
/// documents that have no usable line times. An error is a service that could not
/// say; null is one that has nothing for the track.
#[tauri::command]
pub async fn spotify_lyrics(
    provider: LyricProvider, title: String, artist: String, album: String, duration: f64,
) -> Result<Option<TimedLyrics>, String> {
    let (title, artist, album) = (title.trim(), artist.trim(), album.trim());
    if title.is_empty() || artist.is_empty() {
        return Ok(None);
    }
    let client = match provider {
        LyricProvider::LrcRed => match LRC_RED.as_ref() {
            Some(client) => client,
            None => return Ok(None),
        },
        _ => HTTP.as_ref().ok_or("no HTTP client")?,
    };
    match provider {
        LyricProvider::Lrclib => fetch_lrclib(client, "https://lrclib.net", title, artist, album, duration).await
            .map(|found| found.map(|text| TimedLyrics { format: "lrc", text, credits: vec![] })),
        LyricProvider::LrcRed => fetch_lrc_red(client, title, artist, album, duration).await,
        LyricProvider::Unison => fetch_unison(client, title, artist, album, duration).await,
    }.map_err(|_| "no answer".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// A local server that gives each request the status and body `answer` picks by its path, keeping connections open.
    /// Returns its address and the count of connections.
    fn server(answer: fn(&str) -> (u16, &'static str)) -> (String, Arc<AtomicUsize>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (address, count) = (format!("http://{}", listener.local_addr().unwrap()), Arc::new(AtomicUsize::new(0)));
        let opened = Arc::clone(&count);
        std::thread::spawn(move || for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            opened.fetch_add(1, Ordering::SeqCst);
            std::thread::spawn(move || {
                let (mut text, mut chunk) = (String::new(), [0u8; 4096]);
                while let Ok(n @ 1..) = stream.read(&mut chunk) {
                    text.push_str(&String::from_utf8_lossy(&chunk[..n]));
                    if !text.contains("\r\n\r\n") { continue; }
                    let (status, body) = answer(text.split(' ').nth(1).unwrap_or(""));
                    text.clear();
                    let _ = write!(stream, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{body}", body.len());
                }
            });
        });
        (address, count)
    }

    fn ask(answer: fn(&str) -> (u16, &'static str)) -> (Answer<String>, usize) {
        let (base, connections) = server(answer);
        let client = http("test").unwrap();
        let found = tauri::async_runtime::block_on(fetch_lrclib(&client, &base, "Song", "Artist", "Album", 100.0));
        (found, connections.load(Ordering::SeqCst))
    }

    #[test]
    fn no_lyrics_is_not_the_same_as_no_answer() {
        let (found, connections) = ask(|path| if path.starts_with("/api/get") { (404, "{}") } else { (200, "[]") });
        assert_eq!(found, Ok(None), "it was asked and has none");
        assert_eq!(connections, 1, "the second query goes over the connection of the first");
        assert_eq!(ask(|_| (503, "")).0, Err(Unanswered));
        assert_eq!(ask(|path| if path.starts_with("/api/get") { (404, "{}") } else { (429, "") }).0, Err(Unanswered));
        assert_eq!(ask(|path| if path.starts_with("/api/get") { (500, "") } else { (200, "[]") }).0, Err(Unanswered));
        assert_eq!(ask(|_| (200, "not json")).0, Err(Unanswered));
        assert_eq!(
            ask(|path| if path.starts_with("/api/get") { (500, "") } else {
                (200, r#"[{"trackName":"Song","artistName":"Artist","albumName":"Album","duration":100,"syncedLyrics":"[00:01] Hi"}]"#)
            }).0,
            Ok(Some("[00:01] Hi".into())), "found all the same",
        );
    }

    #[test]
    fn only_non_empty_synced_lyrics_count() {
        assert_eq!(synced(&json!({ "syncedLyrics": " [00:01.00] Hi \n" })), Some("[00:01.00] Hi"));
        assert_eq!(synced(&json!({ "syncedLyrics": "  " })), None);
        assert_eq!(synced(&json!({ "syncedLyrics": null, "plainLyrics": "Hi" })), None);
        assert_eq!(synced(&json!({})), None);
    }

    #[test]
    fn search_prefers_the_right_album_then_the_closest_duration() {
        let records = [
            json!({ "trackName": "Song", "artistName": "Artist", "albumName": "Live", "duration": 147, "syncedLyrics": "live" }),
            json!({ "trackName": "Song", "artistName": "Artist", "albumName": "Album", "duration": 149, "syncedLyrics": "longer" }),
            json!({ "trackName": "Song", "artistName": "Artist", "albumName": "Album", "duration": 146, "syncedLyrics": "best" }),
            json!({ "trackName": "Song", "artistName": "Cover", "albumName": "Album", "duration": 147, "syncedLyrics": "cover" }),
        ];
        assert_eq!(best_lyrics(&records, "song", "Artist", "Album", 147.0).as_deref(), Some("best"));
        assert_eq!(best_lyrics(&records, "Song", "Artist", "Album", 158.0), None);
        assert_eq!(best_lyrics(&records, "Song", "Artist", "", 0.0), None);
    }

    #[test]
    fn a_close_variant_does_not_displace_the_original_release() {
        let records = [
            json!({ "trackName": "Song - Cuarteto", "artistName": "Artist", "albumName": "Song - Cuarteto", "duration": 148, "syncedLyrics": "variant" }),
            json!({ "trackName": "Song", "artistName": "Artist", "albumName": "Song", "duration": 153, "syncedLyrics": "original" }),
        ];
        assert_eq!(best_lyrics(&records, "Song", "Artist", "Song", 147.0).as_deref(), Some("original"));
        assert_eq!(best_lyrics(&records, "Song", "Artist", "Unknown", 147.0), None);
    }

    #[test]
    fn unison_requires_timing_and_credits_for_the_matching_recording() {
        let mut record = json!({
            "videoId": "video-id", "submitter": {"displayName": "Curator", "keyId": "abcdef"},
            "format": "ttml", "syncType": "linesync", "lyrics": "<tt/>", "matchedBy": "song_artist",
        });
        let result = unison_result(&record).unwrap();
        assert_eq!(result.format, "ttml");
        assert_eq!(result.credits[0].url, "https://unison.betterlyrics.org/song/video-id");
        assert_eq!(result.credits[1].name, "Curator");
        record["matchedBy"] = json!("linked_video");
        assert!(unison_result(&record).is_none());
        record["matchedBy"] = json!("song_artist");
        record["syncType"] = json!("plain");
        assert!(unison_result(&record).is_none());
        record["syncType"] = json!("linesync");
        record["submitter"]["keyId"] = json!("../other");
        assert!(unison_result(&record).is_none());
    }
}
