import test from "node:test";
import assert from "node:assert/strict";
import { parseLrc, lineIndexAt, lyricWindow, lyricTiming, setLyricTiming } from "../src/core/lyrics.ts";

const LRC = `[ar:Someone]\n[00:10.50] First\n[00:14.00] Second\n[00:14.00][01:02.5] Chorus\n[00:20.000]\n[00:25.1] Last`;

test("parseLrc reads stamps, repeats and skips tags", () => {
  const lines = parseLrc(LRC);
  assert.equal(lines[0].text, "First");
  assert.equal(lines[0].time, 10.5);
  assert.equal(lines.filter((l) => l.text === "Chorus").length, 2);
  assert.ok(lines.some((l) => l.text === "" && l.time === 20));
  assert.deepEqual(lines.map((l) => l.time), [...lines.map((l) => l.time)].sort((a, b) => a - b));
});

test("lineIndexAt finds the line being sung", () => {
  const lines = parseLrc(LRC);
  assert.equal(lineIndexAt(lines, 5), -1);
  assert.equal(lineIndexAt(lines, 10.5), 0);
  assert.equal(lines[lineIndexAt(lines, 16)].text, "Chorus");
});

test("lyricWindow leads by one second and adds the track's individual correction", () => {
  const lines = parseLrc(LRC);
  assert.equal(lyricWindow(lines, 12.9).current, "First");
  assert.equal(lyricWindow(lines, 13.1).current, "Chorus");
  assert.equal(lyricWindow(lines, 14).current, "Chorus");
  assert.equal(lyricWindow(lines, 13.5, 0.5).current, "Chorus");
  assert.equal(lyricWindow(lines, 13.5, -1).current, "First");
  assert.equal(lyricWindow(lines, 0).current, "");
});

test("the adjustment is capped, resettable and isolated by recording", () => {
  const track = { id: "track", title: "Song", artist: "Artist", album: "Original", duration: 145 };
  assert.equal(lyricTiming(track), 0);
  setLyricTiming(track, -20);
  assert.equal(lyricTiming(track), -15);
  assert.equal(lyricTiming({ ...track, duration: 150 }), 0);
  assert.equal(lyricTiming({ ...track, album: "Live" }), 0);
  setLyricTiming(track, 0);
  assert.equal(lyricTiming(track), 0);
});
