// What the chat does when an answer fails, is cut or is stopped (src/views/chat.ts),
// and what Escape does in the chat and in the launch card.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
import { calls, internals, sent } from "./tauri.mjs";

installFakeDom();
const { buildPrompt } = await import("../src/views/chat.ts");
const { buildLaunch } = await import("../src/views/launch.ts");
const { DEFAULT_SETTINGS, State } = await import("../src/core/state.ts");

let answers;
const plainInvoke = internals.invoke;
internals.invoke = async (cmd, args) => {
  const result = await plainInvoke(cmd, args);
  if (cmd in answers) return typeof answers[cmd] === "function" ? answers[cmd](args) : answers[cmd];
  return result;
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let view;
beforeEach(() => {
  calls.length = 0;
  answers = {};
  State.settings = { ...DEFAULT_SETTINGS, chatModels: {} };
  State.chatHistory = [];
  State.stateOverride = null;
  State.view = "prompt";
  State.promptFile = null;
  State.pendingApproval = null;
  State.noteMessage = null;
  view = buildPrompt(() => {});
  view.sync();
});

const $ = (cls) => view.el.querySelector(cls);
/** A key pressed in `target`, going up to `root` as in a page. */
const press = (target, root, k) => {
  const event = { key: k, defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
  for (const el of [target, root]) {
    if (event.stopped) break;
    for (const fn of el.listeners.get("keydown") ?? []) fn(event);
  }
  return event;
};
const ask = async (text) => {
  $(".chat-input").value = text;
  $(".send-btn").fire("click");
  await flush();
  await flush();
};

test("a question that failed goes back in the field with its file", async () => {
  answers.chat_send = () => Promise.reject(new Error("Claude API 529: overloaded"));
  State.promptFile = { name: "a.txt", path: "C:/Nubo/inbox/a.txt" };
  await ask("sum it up");
  assert.equal(State.view, "note");
  assert.equal(State.noteMessage, "Claude API 529: overloaded");
  assert.equal($(".chat-input").value, "sum it up");
  assert.equal(State.promptFile?.name, "a.txt");
  // The model never answered it: it is not part of the conversation.
  assert.deepEqual(State.chatHistory, []);
});

test("a failure never takes the place of another view or of a request", async () => {
  let fail;
  answers.chat_send = () => new Promise((_, reject) => (fail = reject));
  await ask("hello");
  State.view = "approval";
  State.pendingApproval = { requestId: "r1" };
  fail(new Error("no connection"));
  await flush();
  assert.equal(State.view, "approval");
  assert.equal(State.noteMessage, null);
  view.sync();
  assert.match($(".chat-log").textContent, /hello.*no connection/);
  assert.equal($(".chat-input").value, "hello");

  // Asked again, the failed try leaves the chat.
  State.view = "prompt";
  State.pendingApproval = null;
  answers.chat_send = { text: "Hi!" };
  await ask("hello");
  assert.deepEqual(State.chatHistory.map((m) => m.content), ["hello", "Hi!"]);
});

test("an answer that was cut says so under it", async () => {
  answers.chat_send = { text: "Half an", notice: "The answer was too long and was cut." };
  await ask("a long story");
  view.sync();
  assert.equal($(".reply").textContent, "Half anThe answer was too long and was cut.");
  assert.equal(State.chatHistory[1].content, "Half an", "the notice is not part of the answer");
});

test("the send button stops the answer being written and gives the question back", async () => {
  let fail;
  answers.chat_send = () => new Promise((_, reject) => (fail = reject));
  answers.chat_stop = () => fail(new Error("Cancelled"));
  await ask("hello");
  assert.equal($(".send-btn").title, "Stop");
  $(".send-btn").fire("click");
  await flush();
  await flush();
  assert.equal(sent("chat_stop").length, 1);
  assert.equal(sent("chat_send").length, 1);
  assert.equal(State.view, "prompt");
  assert.deepEqual(State.chatHistory, []);
  assert.equal($(".chat-input").value, "hello");
  assert.equal($(".send-btn").title, "Send");
});

test("Escape closes the open picker first, then reaches the island", async () => {
  const input = $(".chat-input");
  $(".model-btn").fire("click");
  assert.ok($(".chat-body").classList.contains("picking"));
  assert.equal(press(input, view.el, "Escape").stopped, true);
  assert.ok(!$(".chat-body").classList.contains("picking"));
  assert.equal(press(input, view.el, "Escape").stopped, false);
  assert.equal(press(input, view.el, "a").stopped, true);
});

test("Escape in the launch card closes its menu first, then reaches the island", () => {
  const card = buildLaunch({ blip() {}, holdOpen() {}, keyboard() {}, launched() {} });
  const input = card.el.querySelector(".chat-input");
  const body = card.el.querySelector(".launch-body");
  card.el.querySelector(".launch-project").fire("click");
  assert.ok(body.classList.contains("choosing"));
  assert.equal(press(input, card.el, "Escape").stopped, true);
  assert.ok(!body.classList.contains("choosing"));
  assert.equal(press(input, card.el, "Escape").stopped, false);
});
