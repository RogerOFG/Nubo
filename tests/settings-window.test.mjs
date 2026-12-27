// The Nubo window as it boots: every page of it, the names and states of its
// controls, what it does when Rust refuses a save, and what a page leaves behind.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { allListeners, answers, emitAll, installWebview, listenersOf, sentCalls, settle } from "./webview.mjs";

const { win } = installWebview();
const { DEFAULT_SETTINGS } = await import("../src/core/state.ts");
const { setLanguage, t } = await import("../src/i18n/i18n.ts");

const PREFS = {
  enabled: true, key: "right_ctrl", keyCombo: [], edge: "bottom", hidePill: false, mic: "", keepDays: 30, cleanup: false,
  defaultStyle: "natural", summaryEngine: "off", openAtLaunch: true, voice: false, voiceOutput: "elevenlabs",
  voiceGender: "female", muteOthers: true, oneTapHandsFree: false,
};
let prefs = { ...PREFS };
answers.set("boot", () => ({ settings: { ...DEFAULT_SETTINGS, language: "en" }, version: "0.0.0", packaged: false }));
answers.set("flow_status", () => ({
  prefs: { ...prefs }, models: { parakeet: { state: "ready" }, downloadMb: 700 }, keys: "ok", hasClaudeKey: false,
  mics: [], platform: "windows", autostarted: false,
}));
const accept = () => {
  answers.set("save_settings", null);
  answers.set("flow_set_prefs", ({ prefs: next }) => { prefs = next; return null; });
};
const refuse = () => {
  const no = () => { throw "disk full"; };
  answers.set("save_settings", no);
  answers.set("flow_set_prefs", no);
};
accept();

const root = document.createElement("div");
root.id = "hub";
document.body.append(root);
await import("../src/settings/main.ts");
await settle();

const items = () => root.find(".hub-item");
const open = async (index) => { items()[index].fire("click"); await settle(); };
const named = async (title) => open(items().findIndex((b) => b.textContent === t(title)));
const line = () => root.find(".hub-save-alert")[0];
const nameOf = (el) => {
  const id = el.getAttribute("aria-labelledby");
  if (id) return document.getElementById(id)?.textContent ?? "";
  return el.getAttribute("aria-label") ?? "";
};
/** The control read out as `title` on the page. */
const control = (title) => {
  const found = root.querySelectorAll(".switch,select,input,.hub-segmented").find((el) => nameOf(el) === title);
  assert.ok(found, `no control called ${title}`);
  return found;
};
const pressed = (el) => el.getAttribute("aria-pressed");
const change = async (el, value) => { el.value = value; el.fire("change"); await settle(); };
const click = async (el) => { el.fire("click"); await settle(); };

beforeEach(async () => { accept(); setLanguage("en"); await settle(); });

test("every page draws, its switches and lists named and in their state from the start", async () => {
  let switches = 0;
  for (const lang of ["en", "es"]) {
    setLanguage(lang);
    await settle();
    for (let i = 0; i < items().length; i++) {
      await open(i);
      const page = items()[i].textContent;
      assert.ok(root.find(".hub-page")[0].textContent.length > 0, page);
      for (const el of root.querySelectorAll(".switch")) {
        switches++;
        assert.equal(pressed(el), String(el.classList.contains("on")), `${page}: ${nameOf(el)}`);
      }
      for (const el of root.querySelectorAll(".switch,select,.hub-segmented")) {
        assert.ok(nameOf(el).trim(), `${page}: a ${el.tagName} has no name`);
      }
    }
  }
  assert.ok(switches > 40, `only ${switches} switches seen`);
});

test("a control's name follows the language", async () => {
  await named("General");
  assert.ok(control("Open on hover"));
  setLanguage("es");
  await settle();
  assert.ok(control(t("Open on hover")));
  assert.notEqual(t("Open on hover"), "Open on hover");
});

test("a General setting that could not be saved is said, and goes back", async () => {
  await named("General");
  const sw = control("Open on hover");
  const was = pressed(sw);
  refuse();
  await click(sw);
  assert.equal(line().hidden, false);
  assert.equal(line().textContent, "Could not save: disk full");
  assert.equal(line().getAttribute("role"), "alert");
  assert.equal(pressed(sw), was);
  const seconds = control("Auto-close");
  seconds.focus();
  await change(seconds, "77");
  assert.equal(seconds.value, String(DEFAULT_SETTINGS.autoCloseInterval), "even the field being edited");

  accept();
  await click(sw);
  assert.notEqual(pressed(sw), was);
  assert.equal(line().hidden, true);
  const last = sentCalls.filter(([cmd]) => cmd === "save_settings").at(-1)[1].settings;
  assert.equal(last.autoCloseInterval, DEFAULT_SETTINGS.autoCloseInterval, "the refused change stays out");
  await click(sw);
});

test("a refused save followed by one that works keeps both changes", async () => {
  await named("General");
  const hover = control("Open on hover");
  const clock = control("Show clock in the island");
  const [a, b] = [pressed(hover), pressed(clock)];
  let tries = 0;
  answers.set("save_settings", () => { if (++tries === 1) throw "busy"; return null; });
  hover.fire("click");
  clock.fire("click");
  await settle();
  assert.notEqual(pressed(hover), a);
  assert.notEqual(pressed(clock), b);
  assert.equal(line().hidden, true);
  await click(hover);
  await click(clock);
});

test("a dictation preference that could not be saved goes back too", async () => {
  await open(6); // Flow → Settings
  refuse();
  const hide = control("Hide the pill until I dictate");
  await click(hide);
  assert.equal(pressed(hide), "false");
  assert.equal(line().textContent, "Could not save: disk full");
  const keep = control("Keep the history");
  await change(keep, "7");
  assert.equal(keep.value, "30");
  const where = control("Where the pill is");
  await click(where.find("button")[3]);
  assert.deepEqual(where.find("button").map(pressed), ["true", "false", "false", "false", "false"]);

  accept();
  await click(hide);
  assert.equal(pressed(hide), "true");
  assert.equal(line().hidden, true);
  assert.equal(prefs.hidePill, true);
  assert.equal(prefs.keepDays, 30, "the refused changes stay out");
  await click(hide);
});

test("an integration's switch goes back when the save fails", async () => {
  await named("Integrations");
  // One that is on: turning another on needs a free slot.
  const sw = root.querySelectorAll(".switch.on")[0];
  refuse();
  await click(sw);
  assert.equal(pressed(sw), "true");
  assert.equal(sw.classList.contains("on"), true);
  assert.equal(line().hidden, false);
  await named("General");
  assert.equal(line().hidden, true, "another page starts clean");
});

test("pages leave no listener behind", async () => {
  const round = async () => { for (let i = 0; i < items().length; i++) await open(i); await open(0); };
  await round();
  const [events, onWindow] = [allListeners(), win.count()];
  assert.equal(listenersOf("flow-history"), 1);
  for (let n = 0; n < 3; n++) await round();
  assert.equal(allListeners(), events);
  assert.equal(win.count(), onWindow);
  assert.equal(listenersOf("flow-history"), 1);
  await open(1);
  assert.equal(listenersOf("flow-history"), 0);
});

test("leaving while a shortcut is being recorded gives the keyboard back", async () => {
  prefs = { ...prefs, key: "custom", keyCombo: ["AltLeft", "KeyF"] };
  await open(6);
  const before = win.count("keydown");
  await click(root.find("button").find((b) => b.textContent === "Record"));
  assert.equal(win.count("keydown"), before + 1);
  await open(0);
  assert.equal(win.count("keydown"), before);
  prefs = { ...PREFS };
});

test("settings changed elsewhere show on the page that is open", async () => {
  await named("General");
  const sw = control("Open on hover");
  const next = pressed(sw) !== "true";
  emitAll("settings-changed", { openOnHover: next });
  await settle();
  assert.equal(pressed(sw), String(next));
});
