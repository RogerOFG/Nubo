// The island's cards and drawing rules that need no real browser.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { State } = await import("../src/core/state.ts");
const { buildApproval, buildError, buildQuestion } = await import("../src/views/views.ts");
const { pressable, h } = await import("../src/views/dom.ts");
const { questionHeight, QUESTION_MAX_H, QUESTION_PICKER_H, PANEL_H } = await import("../src/core/layout.ts");
const { Spring, frameDue } = await import("../src/core/anim.ts");
const { SHIMMER_STEP_MS, Shimmer, shimmerPosition } = await import("../src/island/shimmer.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");
setLanguage("en");

const button = (view, text) => view.el.find("button").find((b) => b.textContent === text);
const press = (b) => b.fire("click");
const question = (text, ...labels) =>
  ({ question: text, options: labels.map((label) => ({ label, description: "" })), multiSelect: false });

function clock(t) {
  let now = Math.ceil(performance.now()); // whole, so that adding to it is exact
  t.mock.method(performance, "now", () => now);
  return (ms) => { now += ms; };
}

test("an answer ignores the click that was already on its way, on every question", (t) => {
  const wait = clock(t);
  State.pendingApproval = { requestId: "q1", sessionId: "s", pillId: "p", tool: "AskUserQuestion", command: "",
    questions: [question("First?", "Yes", "No"), question("Second?", "Red", "Blue")] };
  const sent = [];
  const view = buildQuestion({ answer: (a) => sent.push(a), answerInTerminal: () => sent.push("terminal"), foldApproval() {} });
  view.sync();
  wait(40);
  press(button(view, "Yes"));
  press(button(view, "Answer in terminal"));
  view.sync();
  assert.match(view.el.textContent, /First\?/);
  wait(600);
  press(button(view, "Yes"));
  view.sync();
  press(button(view, "Red")); // the second half of a double click
  assert.deepEqual(sent, []);
  wait(600);
  press(button(view, "Red"));
  assert.deepEqual(sent, [{ "First?": "Yes", "Second?": "Red" }]);
  State.pendingApproval = null;
});

test("the permission card shows its keys, and decides only the request it shows", (t) => {
  const wait = clock(t);
  const ask = (requestId) => ({ requestId, sessionId: "s", pillId: "p", tool: "Bash", command: `Bash · ${requestId}` });
  State.pendingApproval = ask("r1");
  const did = [];
  const view = buildApproval({ decide: (d) => did.push(d), foldApproval() {} });
  view.sync();
  assert.ok(button(view, "AllowY") && button(view, "DenyN"));
  assert.equal(button(view, "AllowY").getAttribute("aria-keyshortcuts"), "Y");
  wait(700);
  State.pendingApproval = ask("r2"); // not drawn yet
  press(button(view, "AllowY"));
  view.command("allow");
  assert.deepEqual(did, []);
  view.sync();
  wait(700);
  press(button(view, "AllowY"));
  assert.deepEqual(did, ["allow"]);
  State.pendingApproval = null;
});

test("Y and N answer a permission card only after the same pause as a click", (t) => {
  const wait = clock(t);
  State.pendingApproval = { requestId: "k1", sessionId: "s", pillId: "p", tool: "Bash", command: "Bash · npm test" };
  const did = [];
  const view = buildApproval({ decide: (d) => did.push(d), foldApproval() {} });
  view.sync();
  view.command("allow"); // pressed as the card popped up
  view.command("deny");
  wait(300);
  view.command("allow");
  assert.deepEqual(did, []);
  wait(300);
  view.command("deny");
  assert.deepEqual(did, ["deny"]);
  // A command cut short has no Allow: its key does nothing either.
  State.pendingApproval = { requestId: "k2", sessionId: "s", pillId: "p", tool: "Bash", command: "npm …", commandCut: true };
  view.sync();
  wait(700);
  view.command("allow");
  assert.deepEqual(did, ["deny"]);
  view.command("deny");
  assert.deepEqual(did, ["deny", "deny"]);
  // In Spanish the card says S for Sí.
  setLanguage("es");
  State.pendingApproval = { requestId: "k3", sessionId: "s", pillId: "p", tool: "Bash", command: "Bash · ls" };
  view.sync();
  assert.ok(button(view, "PermitirS") && button(view, "DenegarN"));
  setLanguage("en");
  State.pendingApproval = null;
});

test("the error card opens where the error is", () => {
  const did = [];
  const view = buildError({ openTerminal: () => did.push("terminal"), openTarget: () => did.push("target"), collapse: () => did.push("ok") });
  const show = (id, source) => {
    State.tasks = [{ id, name: id, color: "#ffffff", state: "error", steps: [], stepIndex: 0, source, isIntegration: true }];
    State.focusId = id;
    view.sync();
    return view.el.find("button").map((b) => b.textContent);
  };
  assert.deepEqual(show("integration_claude", "claudeCode"), ["Open terminal", "OK"]);
  press(button(view, "Open terminal"));
  assert.deepEqual(show("integration_n8n", "n8n"), ["Open in n8n", "OK"]);
  press(button(view, "Open in n8n"));
  assert.deepEqual(show("agent_codex", "agent"), ["Open Codex", "OK"]);
  press(button(view, "OK"));
  assert.deepEqual(did, ["terminal", "target", "ok"]);
  State.tasks = [];
});

test("an element made pressable answers Enter and Space, once, and not for a button inside", () => {
  const el = pressable(h("div", {}));
  let clicks = 0;
  el.click = () => clicks++;
  const key = (key, extra = {}) => {
    for (const fn of el.listeners.get("keydown")) fn({ key, target: el, repeat: false, preventDefault() {}, ...extra });
  };
  assert.equal(el.getAttribute("role"), "button");
  assert.equal(el.getAttribute("tabindex"), "0");
  key("Enter");
  key(" ");
  key("a");
  key("Enter", { repeat: true });
  key("Enter", { target: {} });
  assert.equal(clicks, 2);
});

test("the question card grows with its content, inside the window", () => {
  assert.equal(questionHeight(0), QUESTION_PICKER_H);
  assert.equal(questionHeight(200), 254);
  assert.equal(questionHeight(2000), QUESTION_MAX_H);
  assert.ok(QUESTION_MAX_H + 12 <= PANEL_H, "the plan pills' row still fits");
});

/** Frames drawn in a second on a monitor of `hz`, and where a spring is after `until` ms. */
function run(hz, until = 1000) {
  let last = -Infinity, frames = 0;
  const spring = new Spring(0);
  spring.target = 100;
  let previous = 0;
  for (let i = 1; i * 1000 / hz <= until + 0.001; i++) {
    const now = i * 1000 / hz;
    if (!frameDue(now, last)) continue;
    spring.step((now - previous) / 1000);
    previous = last = now;
    frames++;
  }
  // The same spring, drawn at every 240th of a second up to the same moment.
  const smooth = new Spring(0);
  smooth.target = 100;
  for (let i = 0; i < Math.round(last * 0.24); i++) smooth.step(1 / 240);
  return { frames, drift: Math.abs(spring.value - smooth.value) };
}

test("a fast monitor draws about 60 frames a second, a 60 Hz one all of them, at the same speed", () => {
  assert.equal(run(60).frames, 60);
  for (const hz of [75, 120, 144, 165, 240, 360]) {
    const { frames } = run(hz);
    assert.ok(frames >= 50 && frames <= 78, `${hz} Hz: ${frames}`);
  }
  for (const hz of [60, 120, 240]) assert.ok(run(hz, 200).drift < 2, `${hz} Hz: ${run(hz, 200).drift}`);
  assert.equal(frameDue(10, 5000), true, "a clock that went back");
});

test("what only breathes is drawn about 30 times a second", () => {
  for (const hz of [60, 120, 144]) {
    let last = -Infinity, frames = 0;
    for (let i = 1; i <= hz; i++) if (frameDue(i * 1000 / hz, last, true)) { last = i * 1000 / hz; frames++; }
    assert.ok(frames >= 27 && frames <= 36, `${hz} Hz: ${frames}`);
  }
});

test("breathing is calm; anything quicker is not", async () => {
  const { BotEngine } = await import("../src/nubo/engine.ts");
  const engine = new BotEngine();
  let clock = performance.now();
  const real = performance.now;
  performance.now = () => clock;
  try {
    engine.setState("sleeping");
    let calm = 0;
    for (let i = 0; i < 600; i++) {
      clock += 1000 / 30;
      engine.update(1 / 30);
      assert.equal(engine.busy, true, "breathing keeps the frames coming");
      if (i >= 300 && !engine.lively) calm++;
    }
    assert.ok(calm > 270, `calm in ${calm} of 300 frames`);
    engine.setState("approval");
    assert.equal(engine.lively, true);
  } finally {
    performance.now = real;
  }
});

test("the shimmer moves 25 times a second, only while a row shows it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let moves = 0;
  const row = (style) => ({ style: { ...style, set backgroundPosition(_) { moves++; } } });
  const shown = row({ opacity: "1" });
  const rows = [shown, row({ opacity: "0" }), row({ opacity: "1", animationPlayState: "paused" })];
  const view = { querySelectorAll: () => rows };
  const shimmer = new Shimmer();
  shimmer.sync(view);
  shimmer.sync(view);
  for (let i = 0; i < 25; i++) t.mock.timers.tick(SHIMMER_STEP_MS);
  assert.equal(moves, 26, "one row, one timer");
  shown.style.animationPlayState = "paused";
  t.mock.timers.tick(1000);
  assert.equal(moves, 26, "the turn ended");
  shown.style.animationPlayState = "";
  shimmer.sync(view);
  assert.equal(moves, 27);
  shimmer.sync(null);
  t.mock.timers.tick(1000);
  assert.equal(moves, 27, "the island closed");
  assert.equal(shimmerPosition(0), "130.0% 0");
  assert.equal(shimmerPosition(1100), "0.0% 0");
});

test("the release notes are not part of the island's own code", () => {
  const source = readFileSync(new URL("../src/whats-new/controller.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import .*whats-new\.json/m);
  assert.match(source, /import\("\.\/whats-new\.json"\)/);
});
