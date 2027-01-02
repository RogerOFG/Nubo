// The island's own settings writes: a refused save is said in the notification list (once),
// and the notice goes as soon as a save works again.

import { test } from "node:test";
import assert from "node:assert/strict";
import { internals } from "./tauri.mjs";

const { Bridge } = await import("../src/core/bridge.ts");
const { Notices } = await import("../src/core/notifications.ts");
const { SETTINGS_UNSAVED, saveSettings } = await import("../src/core/settings-save.ts");

const notices = () => Notices.items.filter((item) => item.key === SETTINGS_UNSAVED);

test("Bridge.saveSettings tells a refused save from a saved one", async (context) => {
  let refuse = true;
  const invoke = internals.invoke;
  context.mock.method(internals, "invoke", async (cmd, args) => {
    if (cmd === "save_settings" && refuse) throw "disk full";
    return invoke(cmd, args);
  });
  context.mock.method(console, "error", () => {});
  assert.equal(await Bridge.saveSettings({}), false);
  refuse = false;
  assert.equal(await Bridge.saveSettings({}), true);
});

test("a setting the island could not save is said once, and goes when a save works", async (context) => {
  let works = false;
  context.mock.method(Bridge, "saveSettings", async () => works);
  assert.equal(await saveSettings(), false);
  assert.equal(await saveSettings(), false);
  assert.equal(notices().length, 1, "one notice, however many tries");
  assert.equal(notices()[0].title, "Couldn't save");
  assert.equal(notices()[0].kind, "nubo");
  assert.equal(notices()[0].important, false, "never over what is on screen");
  works = true;
  assert.equal(await saveSettings(), true);
  assert.deepEqual(notices(), []);
});

test("the island writes its settings only through the helper that says when it fails", async () => {
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts") && !path.endsWith("settings-save.ts")
        && /Bridge\.saveSettings\(/.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
