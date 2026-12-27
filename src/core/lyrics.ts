// Synced lyrics for the Spotify pill, fetched by src-tauri/src/lyrics.rs.
//
// This file holds the pure rules (parsing, which line is current) and the
// page's copy of the current track's lyrics.

import { Bridge } from "./bridge";
import { Spotify, isAd, spotifyPosition, type SpotifyTrack } from "./spotify";
import { State } from "./state";

export const LYRIC_TIMING_LIMIT = 15;
export const LYRICS_LEAD_SECONDS = 1;

export interface LyricLine {
  /** Seconds from the start of the track. */
  time: number;
  text: string;
}

const providers = ["lrclib", "lrcRed", "unison"] as const;
export type LyricProvider = (typeof providers)[number];
export interface LyricCredit { name: string; url: string }
export interface TimedLyrics { format: "lrc" | "ttml"; text: string; credits: LyricCredit[] }

/**
 * LRC text → lines in time order. `[mm:ss.xx] words`; a line may carry several
 * stamps (a repeated chorus); `[ar:…]`-style tags and blank lines are skipped.
 * Enhanced LRC word stamps `<mm:ss.xx>` are hidden; line stamps still drive playback.
 * An empty line of text is kept: it is the silence between verses.
 */
export function parseLrc(raw: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const row of raw.split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (stamps.length === 0) continue;
    const text = row.replace(/\[[^\]]*\]/g, "")
      .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "").trim();
    for (const m of stamps) {
      const frac = m[3] ? Number(`0.${m[3]}`) : 0;
      lines.push({ time: Number(m[1]) * 60 + Number(m[2]) + frac, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

function ttmlTime(value: string | null): number {
  if (value == null) return NaN;
  const offset = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value);
  if (offset) return Number(offset[1]) / (offset[2] === "ms" ? 1000 : 1);
  if (!/^(?:(?:\d+:)?\d{1,2}:)?\d+(?:\.\d+)?$/.test(value)) return NaN;
  return value.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

export function parseTtml(raw: string): LyricLine[] {
  const doc = new DOMParser().parseFromString(raw, "application/xml");
  if (doc.documentElement.localName !== "tt") return [];
  const body = doc.getElementsByTagNameNS("*", "body")[0];
  if (!body) return [];
  const lines: LyricLine[] = [];
  for (const paragraph of body.getElementsByTagNameNS("*", "p")) {
    for (const span of paragraph.getElementsByTagNameNS("*", "span")) {
      // Some providers include translations, romanizations and backing vocals
      // inside the lead line. Render the lead text only.
      const role = span.getAttributeNS("http://www.w3.org/ns/ttml#metadata", "role")
        ?? span.getAttribute("ttm:role");
      if (role?.startsWith("x-")) span.textContent = "";
    }
    const text = paragraph.textContent?.trim() ?? "";
    let time = ttmlTime(paragraph.getAttribute("begin"));
    if (!Number.isFinite(time)) {
      const firstWord = Array.from(paragraph.getElementsByTagNameNS("*", "span"))
        .find((span) => span.hasAttribute("begin") && span.textContent?.trim());
      time = ttmlTime(firstWord?.getAttribute("begin") ?? null);
    }
    if (text && Number.isFinite(time)) lines.push({ time, text });
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** Index of the line being sung at `position` (seconds), or -1 before the first. */
export function lineIndexAt(lines: readonly LyricLine[], position: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= position) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Positive adjustments show lines earlier, negative adjustments later. */
export function lyricWindow(lines: readonly LyricLine[], position: number, adjustment = 0) {
  const i = lineIndexAt(lines, position + LYRICS_LEAD_SECONDS + adjustment);
  return {
    index: i,
    previous: i > 0 ? lines[i - 1].text : "",
    current: i >= 0 ? lines[i].text : "",
    next: i + 1 < lines.length ? lines[i + 1].text : "",
  };
}

// ── The card's lyrics view (the speech-bubble button) ───────────────────────

const VIEW_KEY = "nubo.lyricsView";
let viewOn = (() => {
  try {
    return localStorage.getItem(VIEW_KEY) === "1";
  } catch {
    return false;
  }
})();

/**
 * "Back" from the lyrics view: the other pills show again, but the lyrics view
 * stays chosen — it comes back when the bubble is pressed or the Spotify card
 * is opened again. For this run only.
 */
let backed = false;

/** The Spotify card shows the lyrics beside the player (the bubble button). */
export function lyricsView(): boolean {
  return viewOn && !backed;
}

/** The lyrics view was left with Back and not yet returned to. */
export function lyricsBacked(): boolean {
  return viewOn && backed;
}

export function setLyricsBack(on: boolean) {
  if (backed === on) return;
  backed = on;
  State.notify();
}

export function setLyricsView(on: boolean) {
  viewOn = on;
  try {
    localStorage.setItem(VIEW_KEY, on ? "1" : "0");
  } catch {
    /* a nicety */
  }
  State.notify();
}

/** True while the lyrics for the current track are still being fetched. */
export function lyricsLoading(): boolean {
  const track = Spotify.state.track;
  return loaded != null && track != null && loaded.key === trackKey(track) && loaded.status === "loading";
}

// ── The page's copy ──────────────────────────────────────────────────────────

interface Loaded {
  key: string;
  status: "loading" | "ready" | "none";
  lyrics: ResolvedLyrics | null;
}

interface ResolvedLyrics { lines: LyricLine[]; credits: LyricCredit[] }
let loaded: Loaded | null = null;
const cache = new Map<string, ResolvedLyrics>();
const CACHE_MAX = 40;
/** Tracks every source answered that it has no lyrics for, and when: not asked again for a day. */
const withoutLyrics = new Map<string, number>();
const WITHOUT_LYRICS_MS = 86_400_000;
const WITHOUT_LYRICS_MAX = 500;

function trackKey(track: SpotifyTrack): string {
  return JSON.stringify([track.id, track.title, track.artist, track.album, Math.round(track.duration)]);
}

const timingByTrack = new Map<string, number>();

export function lyricTiming(track: SpotifyTrack): number {
  const key = `nubo.lyricsTiming:${trackKey(track)}`;
  let value = timingByTrack.get(key);
  if (value === undefined) {
    try {
      const stored = Number(localStorage.getItem(key));
      value = Number.isFinite(stored) && Math.abs(stored) <= LYRIC_TIMING_LIMIT ? stored : 0;
    } catch {
      value = 0;
    }
    timingByTrack.set(key, value);
  }
  return value;
}

export function setLyricTiming(track: SpotifyTrack, seconds: number) {
  if (!Number.isFinite(seconds)) return;
  const value = Math.max(-LYRIC_TIMING_LIMIT, Math.min(LYRIC_TIMING_LIMIT, seconds));
  if (lyricTiming(track) === value) return;
  const key = `nubo.lyricsTiming:${trackKey(track)}`;
  timingByTrack.set(key, value);
  try {
    if (value === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch {
    /* The adjustment still applies for this run. */
  }
  State.notify();
}

/** The lyrics are on: the speech-bubble button of the Spotify card is its switch. */
export function lyricsEnabled(): boolean {
  return viewOn;
}

/** The current track's lines, once they have arrived (and the feature is on). */
function currentResult(): ResolvedLyrics | null {
  const track = Spotify.state.track;
  if (!lyricsEnabled() || !track || isAd(track) || !loaded) return null;
  return loaded.key === trackKey(track) && loaded.status === "ready" ? loaded.lyrics : null;
}

export function currentLyrics(): readonly LyricLine[] | null {
  return currentResult()?.lines ?? null;
}

export function currentLyricCredits(): readonly LyricCredit[] | null {
  return currentResult()?.credits ?? null;
}

/** The window of lines to show right now, or null when there is nothing to show. */
export function currentLyricWindow(nowMs: number = Date.now()) {
  const track = Spotify.state.track;
  const lines = currentLyrics();
  if (!track || !lines) return null;
  return lyricWindow(lines, spotifyPosition(Spotify.state, nowMs), lyricTiming(track));
}

/** Called whenever the player or the settings change: fetches the lyrics a new track needs. */
export function syncLyrics() {
  const track = Spotify.state.track;
  if (!lyricsEnabled() || !track || isAd(track) || !track.title) {
    loaded = null;
    return;
  }
  const key = trackKey(track);
  if (loaded?.key === key) return;
  const lyrics = cache.get(key);
  if (lyrics) {
    loaded = { key, status: "ready", lyrics };
    State.notify();
    return;
  }
  const none = withoutLyrics.get(key);
  if (none != null && Math.abs(Date.now() - none) < WITHOUT_LYRICS_MS) {
    loaded = { key, status: "none", lyrics: null };
    State.notify();
    return;
  }
  const request: Loaded = { key, status: "loading", lyrics: null };
  loaded = request;
  void loadLyrics(track, request);
}

async function loadLyrics(track: SpotifyTrack, request: Loaded) {
  let answered = true;
  for (const provider of providers) {
    if (loaded !== request || !lyricsEnabled()) return;
    try {
      const result = await Bridge.spotifyLyrics(provider, track.title, track.artist, track.album, track.duration);
      if (loaded !== request || !lyricsEnabled()) return;
      if (!result) continue;
      const lines = result.format === "lrc" ? parseLrc(result.text) : result.format === "ttml" ? parseTtml(result.text) : [];
      if (!lines.some((line) => line.text)) continue;
      const lyrics = { lines, credits: result.credits };
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(request.key, lyrics);
      loaded = { key: request.key, status: "ready", lyrics };
      State.notify();
      return;
    } catch {
      // A provider failure still allows the next provider to answer. But "no
      // lyrics" is then not known: the track is looked up again next time.
      answered = false;
    }
  }
  if (answered) {
    withoutLyrics.delete(request.key);
    withoutLyrics.set(request.key, Date.now());
    if (withoutLyrics.size > WITHOUT_LYRICS_MAX) withoutLyrics.delete(withoutLyrics.keys().next().value!);
  }
  if (loaded !== request) return;
  loaded = { key: request.key, status: "none", lyrics: null };
  State.notify();
}
