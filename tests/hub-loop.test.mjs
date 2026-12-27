// How often the Nubo window's canvases are drawn.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installWebview } from "./webview.mjs";
import { frameDue } from "../src/hub/frames.ts";

/** Drawings in one second of a screen at `hz`. */
function drawn(hz, active) {
  let last = 0;
  let count = 0;
  for (let i = 1; i <= hz; i++) {
    const now = (i * 1000) / hz;
    if (frameDue(now - last, active)) { last = now; count++; }
  }
  return count;
}

test("a decoration is drawn at half rate, whatever the screen's", () => {
  for (const hz of [60, 120, 144, 240]) {
    assert.ok(drawn(hz, false) >= 28 && drawn(hz, false) <= 32, `${hz} Hz: ${drawn(hz, false)}`);
    assert.ok(drawn(hz, true) >= 48 && drawn(hz, true) <= 67, `${hz} Hz: ${drawn(hz, true)}`);
  }
});

test("every Nubo shares one pointer listener", async () => {
  const { win } = installWebview();
  const { liveNubo } = await import("../src/hub/hero.ts");
  for (let i = 0; i < 20; i++) liveNubo(document.createElement("canvas"));
  assert.equal(win.count("pointermove"), 1);
});
