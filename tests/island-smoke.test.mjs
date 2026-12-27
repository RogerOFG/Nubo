// The island as main.ts builds it: it loads, opens, changes view and folds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installWebview, settle } from "./webview.mjs";

installWebview();
const root = document.createElement("div");
document.body.append(root);
const { Island } = await import("../src/island/island.ts");
const { State } = await import("../src/core/state.ts");

test("the island builds, opens on each everyday view and folds", async () => {
  const island = new Island(root);
  island.applySettings();
  await settle();
  assert.ok(root.children.length > 0);
  assert.equal(State.mode, "hidden");

  for (const view of ["overview", "prompt", "tasks", "notifications", "wardrobe", "settings"]) {
    island.setView(view);
    await settle();
    assert.equal(State.mode, "expanded", view);
    assert.equal(State.view, view);
  }
  island.setView("overview");
  island.collapse();
  await settle();
  assert.equal(State.mode, "compact");
});
