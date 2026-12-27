// Cost, model and context of each session, from Claude Code's status line.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { emit } = await import("./tauri.mjs");
const { State, DEFAULT_SETTINGS } = await import("../src/core/state.ts");
const { registerHookHandlers } = await import("../src/island/hooks.ts");
const { contextNearlyFull, noteSessionStats, sessionStats, statsText } = await import("../src/core/session-stats.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");

test("the line says what is known and nothing else", () => {
  setLanguage("en");
  assert.equal(statsText({ costUsd: 0.42, model: "Sonnet", contextPct: 67.6 }), "$0.42 · Sonnet · context 68%");
  assert.equal(statsText({ model: "Opus" }), "Opus");
  assert.equal(noteSessionStats("x", { nubo_cost_usd: "1", nubo_context_percent: -4, nubo_model: " " }), false);
  assert.equal(sessionStats("x"), null);
  assert.equal(noteSessionStats(undefined, { nubo_cost_usd: 1 }), false);
  assert.equal(noteSessionStats("x", { nubo_cost_usd: 1.001 }), true);
  assert.equal(noteSessionStats("x", { nubo_cost_usd: 1.002 }), false, "the same on the card");
  assert.equal(contextNearlyFull({ contextPct: 84.9 }), false);
  assert.equal(contextNearlyFull({ contextPct: 85 }), true);
  assert.equal(contextNearlyFull(null), false);
});

test("a status line fills its session's numbers without waking the island, and they go with it", () => {
  setLanguage("en");
  const asked = [];
  registerHookHandlers({ alert: () => asked.push("alert"), setView: () => asked.push("view"), reveal: () => asked.push("reveal"), dropPin() {} });
  Object.assign(State, { tasks: [], paused: false, settings: { ...DEFAULT_SETTINGS } });
  State.loadIntegrationTasks();
  emit("hook", { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "C:/p", prompt: "hi" });
  asked.length = 0;
  emit("hook", { hook_event_name: "StatusLine", session_id: "s1", nubo_cost_usd: 0.1, nubo_model: "Sonnet", nubo_context_percent: 90 });
  assert.deepEqual(asked, []);
  assert.equal(statsText(sessionStats("s1")), "$0.10 · Sonnet · context 90%");
  assert.equal(sessionStats("s2"), null);
  emit("hook", { hook_event_name: "SessionEnd", session_id: "s1", cwd: "C:/p" });
  assert.equal(sessionStats("s1"), null);
});
