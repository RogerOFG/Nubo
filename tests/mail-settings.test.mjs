// The Mail pages of the Nubo window (src/hub/pages/mail.ts) when Rust can't write the
// settings: the window says so, and the page keeps showing what is really saved.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { answers, installWebview, sentCalls } from "./webview.mjs";

installWebview();
const { mailBannedPage, mailOverviewPage, mailRulesPage } = await import("../src/hub/pages/mail.ts");
const { saveAlert } = await import("../src/hub/save.ts");
const { Bridge } = await import("../src/core/bridge.ts");
const { FlowBridge } = await import("../src/core/flow.ts");

let saved;
let full;
answers.set("mail_triage", () => (
  { settings: structuredClone(saved), journal: [], sent: [], today: { sorted: 0, junk: 0, important: 0 }, windows: true, outlookOpen: true }));
const write = (keep) => (args) => {
  if (full) throw "disk full";
  keep?.(args);
  return null;
};
answers.set("mail_triage_set", write(({ settings }) => { saved = settings; }));
answers.set("save_settings", write());
answers.set("flow_set_prefs", write());
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

let alert;
const open = async (page) => {
  const root = document.createElement("div");
  await page(root, { hero: () => document.createElement("div"), navigate() {} });
  return root;
};
const click = async (el) => { el.fire("click"); await flush(); };
const button = (root, text) => root.find("button").find((b) => b.textContent === text);

beforeEach(() => {
  full = false;
  saved = { autoSort: true, autoSortSince: 1, banned: ["promo"], vip: [], rules: [] };
  alert = saveAlert();
});

test("a banned word that could not be saved is not shown as saved", async () => {
  const root = await open(mailBannedPage);
  const words = () => root.find(".hub-chip").map((c) => c.textContent);
  const field = root.find("input")[0];
  full = true;
  field.value = "sale";
  await click(button(root, "Add"));
  assert.deepEqual(words(), ["promo"]);
  assert.equal(field.value, "sale", "still there to try again");
  assert.equal(alert.textContent, "Could not save: disk full");
  await click(root.find(".hub-chip")[0].find("button")[0]);
  assert.deepEqual(words(), ["promo"]);

  full = false;
  await click(button(root, "Add"));
  assert.deepEqual(words(), ["promo", "sale"]);
  assert.deepEqual(saved.banned, ["promo", "sale"]);
  assert.equal(field.value, "");
  assert.equal(alert.hidden, true);
});

test("a rule that could not be saved stays in the form", async () => {
  const root = await open(mailRulesPage);
  const field = root.find("input")[0];
  full = true;
  field.value = "newsletter";
  await click(button(root, "Add"));
  assert.equal(root.find(".hub-list-row").length, 0);
  assert.equal(field.value, "newsletter");
  assert.equal(alert.hidden, false);
  full = false;
  await click(button(root, "Add"));
  assert.equal(root.find(".hub-list-row").length, 1);
  assert.equal(saved.rules.length, 1);
});

test("the sorting switch goes back when it could not be saved", async () => {
  const root = await open(mailOverviewPage);
  const sw = root.find(".switch")[0];
  full = true;
  const before = sentCalls.length;
  await click(sw);
  assert.equal(sw.getAttribute("aria-pressed"), "true");
  assert.equal(alert.hidden, false);
  assert.deepEqual(sentCalls.slice(before).map(([cmd]) => cmd), ["mail_triage_set"]);
});

test("the island's saves never reject: nobody waits for them", async () => {
  full = true;
  // It says it failed (core/settings-save.ts tells the user), without rejecting.
  assert.equal(await Bridge.saveSettings({}), false);
  assert.equal(await FlowBridge.setPrefs({}), null);
});
