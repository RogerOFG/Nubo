import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { State } = await import("../src/core/state.ts");
const { buildQuestion, buildNote } = await import("../src/views/views.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");

test("a passive Codex question displays the saved text and opens Codex without approval controls", () => {
  setLanguage("en");
  State.tasks = [];
  State.pendingApproval = null;
  State.upsertExternalAgent("agent_codex", "Codex", "#2DD4BF");
  State.setFocus("agent_codex");
  State.focusTask.inputQuestion = { id: "q", message: "Keep the notice?", acknowledged: false };
  State.focusTask.steps = ["apply_patch · later activity"];
  const calls = [];
  const view = buildQuestion({ openTerminal: () => calls.push("codex"), collapse: () => calls.push("accept") });
  view.sync();
  assert.match(view.el.textContent, /Keep the notice\?/);
  assert.equal(view.el.textContent.includes("later activity"), false);
  const buttons = view.el.find("button");
  const open = buttons.find(x => x.textContent === "Open Codex");
  const accept = buttons.find(x => x.textContent === "OK");
  assert.ok(open && accept);
  assert.match(view.el.textContent, /Answer in the source app or terminal/);
  assert.equal(buttons.some(x => ["Allow", "Deny"].includes(x.textContent)), false);
  for (const fn of open.listeners.get("click") ?? []) fn({});
  for (const fn of accept.listeners.get("click") ?? []) fn({});
  assert.deepEqual(calls, ["codex", "accept"]);
});

test("a passive Antigravity question keeps its source and offers navigation rather than fake answers", () => {
  setLanguage("es");
  State.tasks = [];
  State.pendingApproval = null;
  State.upsertExternalAgent("agent_antigravity", "Antigravity", "#c086f5");
  State.setFocus("agent_antigravity");
  State.focusTask.inputQuestion = { id: "agy-1", message: "¿Qué entorno quieres usar?", acknowledged: false };
  const view = buildQuestion({ openTerminal() {}, collapse() {} });
  view.sync();
  assert.match(view.el.textContent, /¿Qué entorno quieres usar\?/);
  assert.match(view.el.textContent, /Responde en la aplicación o terminal de origen/);
  assert.ok(view.el.find("button").some(button => button.textContent === "Abrir el chat"));
  assert.equal(view.el.find("button").some(button => ["Permitir", "Denegar"].includes(button.textContent)), false);
  setLanguage("en");
});

test("a detached session offers exact window choices and cancellation without pretending to answer", async () => {
  setLanguage("en");
  const calls = [];
  State.noteMessage = "Select this session's host";
  State.sessionWindowPicker = {
    choices: [{ id: "100:10", label: "Warp · Project A" }, { id: "200:20", label: "Claude Desktop · Claude" }],
    choose: async id => { calls.push(id); },
  };
  const view = buildNote();
  view.sync();
  const buttons = view.el.find("button");
  assert.deepEqual(buttons.map(button => button.textContent), ["Warp · Project A", "Claude Desktop · Claude", "Cancel"]);
  view.sync();
  assert.equal(view.el.find("button")[0], buttons[0], "a refresh must not swallow a click");
  for (const fn of buttons[1].listeners.get("click") ?? []) fn({});
  await Promise.resolve(); await Promise.resolve();
  for (const fn of buttons[2].listeners.get("click") ?? []) fn({});
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(calls, ["200:20", null]);
  State.sessionWindowPicker = null;
  view.sync();
  assert.equal(view.el.find("button").length, 0);
});
