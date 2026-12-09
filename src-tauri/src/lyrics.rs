// Synced lyrics for the Spotify pill. The island tries each provider in order.
//
// Only the track's title, artist, album and length leave the machine, and only
// when Settings → Spotify lyrics is on (the page never calls this otherwise).
// src/core/lyrics.ts parses the timed document and keeps it per track.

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

fn http(agent: &str) -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(agent)
        .build()
        .ok()
}

async fn get_json(client: &reqwest::Client, url: Url) -> Option<Value> {
    let bytes = get_bytes(client, url).await?;
    serde_json::from_slice(&bytes).ok()
}

async fn get_bytes(client: &reqwest::Client, url: Url) -> Option<Vec<u8>> {
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    crate::net::read_capped(response, LIMIT).await.ok()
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

/// The track's synced lyrics (raw LRC), or None when LRCLIB has none.
///
/// First the signature lookup, then a search ranked by album and duration.
async fn fetch_lrclib(title: &str, artist: &str, album: &str, duration: f64) -> Option<String> {
    let title = title.trim();
    if title.is_empty() {
        return None;
    }
    let client = http(APP_AGENT)?;

    let mut get = Url::parse("https://lrclib.net/api/get").ok()?;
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
    let exact = get_json(&client, get).await;
    let matched = exact.as_ref().and_then(|record| {
        best_lyrics(std::slice::from_ref(record), title, artist, album, duration)
    });
    if matched.is_some() && exact.as_ref().is_some_and(|record| {
        album.trim().is_empty() || same_tag(record, "albumName", album)
    }) {
        return matched;
    }

    let mut search = Url::parse("https://lrclib.net/api/search").ok()?;
    {
        let mut q = search.query_pairs_mut();
        q.append_pair("track_name", title);
        q.append_pair("artist_name", artist.trim());
    }
    let mut results = match get_json(&client, search).await {
        Some(Value::Array(results)) => results,
        _ => Vec::new(),
    };
    results.extend(exact);
    best_lyrics(&results, title, artist, album, duration)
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

async fn fetch_unison(title: &str, artist: &str, album: &str, duration: f64) -> Option<TimedLyrics> {
    let mut url = Url::parse("https://unison.betterlyrics.org/lyrics").ok()?;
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
    let client = http(APP_AGENT)?;
    let result = get_json(&client, url).await?;
    let data = result.get("data")?;
    if !same_tag(data, "song", title) {
        return None;
    }
    unison_result(data)
}

async fn fetch_lrc_red(title: &str, artist: &str, album: &str, duration: f64) -> Option<TimedLyrics> {
    let contact = option_env!("NUBO_LRC_RED_CONTACT").map(str::to_owned)
        .or_else(|| std::env::var("NUBO_LRC_RED_CONTACT").ok())?;
    let contact = contact.trim();
    if !contact.contains('@') || contact.chars().any(char::is_whitespace) || !contact.is_ascii() {
        return None;
    }
    let client = http(&format!(
        "Nubo-Windows/{} (https://github.com/RogerOFG/Nubo; {contact})",
        env!("CARGO_PKG_VERSION")
    ))?;
    let mut search = Url::parse("https://lrc.red/search.json").ok()?;
    search.query_pairs_mut().append_pair("q", &format!("{title} {artist}"));
    let result = get_json(&client, search).await?;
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
    let source = format!("https://lrc.red/s/{isrc}");
    let url = Url::parse(&format!("{source}.ttml")).ok()?;
    let text = String::from_utf8(get_bytes(&client, url).await?).ok()?;
    Some(TimedLyrics {
        format: "ttml", text,
        credits: vec![LyricCredit { name: "LRC.RED".into(), url: source }],
    })
}

/// Fetches a single provider so the island can stop on track changes and skip
/// documents that have no usable line times.
#[tauri::command]
pub async fn spotify_lyrics(
    provider: LyricProvider, title: String, artist: String, album: String, duration: f64,
) -> Option<TimedLyrics> {
    let (title, artist, album) = (title.trim(), artist.trim(), album.trim());
    if title.is_empty() || artist.is_empty() {
        return None;
    }
    match provider {
        LyricProvider::Lrclib => Some(TimedLyrics {
            format: "lrc", text: fetch_lrclib(title, artist, album, duration).await?, credits: vec![],
        }),
        LyricProvider::LrcRed => fetch_lrc_red(title, artist, album, duration).await,
        LyricProvider::Unison => fetch_unison(title, artist, album, duration).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
