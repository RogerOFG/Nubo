// Two sessions of one agent on one pill, sessions that never say they stopped
// (src/island/sessions.ts), and requests over a card that holds the island.

import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { calls, emit, sent } from "./tauri.mjs";
import { registerHookHandlers } from "../src/island/hooks.ts";
import { QUIET_MS, QUIET_TOOL_MS, Sessions } from "../src/island/sessions.ts";
import { DEFAULT_SETTINGS, State } from "../src/core/state.ts";
import { Notices } from "../src/core/notifications.ts";
import { Bridge } from "../src/core/bridge.ts";
import { setLanguage } from "../src/i18n/i18n.ts";

const CLAUDE = "integration_claude";
let asked;
/** Follows the views as the real island does. */
const show = (what) => (view) => {
  asked.push(`${what}:${view}`);
  State.mode = "expanded";
  State.view = view;
};
const island = { alert: show("alert"), setView: show("setView"), reveal() {}, dropPin() {} };
registerHookHandlers(island);

const task = (id = CLAUDE) => State.tasks.find((t) => t.id === id);
const minutes = (n) => mock.timers.tick(n * 60_000);
const settle = () => new Promise(setImmediate);
const on = (session, name, extra = {}) => emit("hook", {
  hook_event_name: name, session_id: session, cwd: `C:/p/${session}`, ...extra,
});
const tool = (session, id, command = "ls", extra = {}) =>
  on(session, "PreToolUse", { tool_name: "Bash", tool_use_id: id, tool_input: { command }, ...extra });
const done = (session, id, extra = {}) => on(session, "PostToolUse", { tool_name: "Bash", tool_use_id: id, ...extra });

beforeEach(() => {
  setLanguage("en");
  mock.timers.enable({ apis: ["setTimeout"] });
  for (const item of [...Notices.items]) Notices.remove(item.id);
  asked = [];
  calls.length = 0;
  Object.assign(State, {
    tasks: [], focusId: null, mode: "compact", view: "overview", paused: false, isPinned: false, compactNotice: false,
    pendingApproval: null, completionCard: null, approvalQueue: [], focusBeforeApproval: null, settings: { ...DEFAULT_SETTINGS },
  });
  State.loadIntegrationTasks();
});

afterEach(() => {
  Sessions.clear();
  mock.timers.runAll();
  mock.timers.reset();
});

// ── Two sessions, one pill (IA-05) ────────────────────────────────────────────

test("a session that stops gives the pill back to the one still working", async () => {
  tool("a", "t1", "cargo build");
  tool("b", "t2");
  done("b", "t2");
  on("b", "Stop", { message: "B is done" });
  await settle();
  assert.equal(task().state, "finished");
  assert.ok(asked.includes("alert:finished"));
  mock.timers.tick(10_000);
  assert.equal(task().state, "working");
  assert.equal(task().sessionId, "a");
  assert.equal(task().name, "a");
  assert.equal(task().finalLine, null);
  assert.equal(task().steps.at(-1), "Runs · cargo build");
  on("a", "Stop");
  mock.timers.tick(10_000);
  assert.equal(task().state, "idle", "nobody is left working");
});

test("a session that ends leaves the other's work alone, shown or not", () => {
  tool("a", "t1");
  tool("b", "t2");
  on("b", "SessionEnd");
  assert.equal(task().state, "working");
  assert.equal(task().sessionId, "a");
  on("c", "SessionStart");
  tool("a", "t3");
  on("c", "SessionEnd");
  assert.equal(task().state, "working");
  assert.ok(task().steps.length > 0);
  on("a", "SessionEnd");
  assert.equal(task().state, "idle");
  assert.equal(task().sessionId, null);
});

test("the count is of the sessions at work, not of those open", () => {
  assert.equal(Sessions.busyCount(CLAUDE), 0);
  tool("a", "t1");
  tool("b", "t2");
  on("c", "SessionStart");
  assert.equal(Sessions.busyCount(CLAUDE), 2);
  on("b", "SessionEnd");
  assert.equal(Sessions.busyCount(CLAUDE), 1);
  on("a", "Stop");
  assert.equal(Sessions.busyCount(CLAUDE), 0);
});

test("another agent's pill is not removed under a session at work", () => {
  const gemini = { nubo_agent: "gemini" };
  tool("a", "t1", "ls", gemini);
  tool("b", "t2", "ls", gemini);
  on("b", "SessionEnd", gemini);
  assert.equal(task("agent_gemini").state, "working");
  assert.equal(task("agent_gemini").name, "Gemini CLI");
  on("b", "Stop", gemini);
  mock.timers.tick(10_000);
  assert.equal(task("agent_gemini").state, "working");
  on("a", "Stop", gemini);
  mock.timers.tick(10_000);
  assert.equal(task("agent_gemini"), undefined);
});

test("an interrupted session does not hide the other one", () => {
  tool("a", "t1");
  tool("b", "t2");
  on("b", "Interrupt");
  assert.equal(task().state, "working");
  assert.equal(task().sessionId, "a");
});

test("a waiting permission outranks what the other session does", () => {
  on("a", "PermissionRequest", { request_id: "r1", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(task().state, "approval");
  tool("b", "t2");
  assert.equal(task().state, "approval");
  on("b", "Stop");
  mock.timers.tick(10_000);
  assert.equal(task().state, "approval");
  assert.equal(State.pendingApproval.requestId, "r1");
});

test("work in another session does not lose the finished card of the first", async (t) => {
  let answer;
  t.mock.method(Bridge, "completionInForeground", () => new Promise((resolve) => { answer = resolve; }));
  tool("a", "t1");
  on("b", "Stop", { message: "B is done" });
  tool("a", "t3");
  answer(false);
  await settle();
  assert.ok(asked.some((x) => x.endsWith(":finished")));
  assert.equal(State.completionCard.task.finalLine, "B is done");
  assert.equal(State.completionCard.task.state, "finished");
});

// ── No Stop (IA-04) ───────────────────────────────────────────────────────────

test("a turn that never stops lets the pill go after a long silence", () => {
  on("a", "UserPromptSubmit", { prompt: "go" });
  mock.timers.tick(QUIET_MS - 1000);
  assert.equal(task().state, "thinking");
  mock.timers.tick(1000);
  assert.equal(task().state, "idle");
  assert.deepEqual(task().steps, []);
  tool("a", "t1");
  assert.equal(task().state, "working", "a session that was only slow comes back");
});

test("a long tool is not a dead session, but it is not for ever either", () => {
  tool("a", "t1", "cargo build");
  minutes(60);
  assert.equal(task().state, "working");
  done("a", "t1");
  mock.timers.tick(QUIET_MS);
  assert.equal(task().state, "idle");
  tool("a", "t2");
  mock.timers.tick(QUIET_TOOL_MS);
  assert.equal(task().state, "idle");
});

test("a dead session hands the pill to the live one", () => {
  on("b", "UserPromptSubmit", { prompt: "go" });
  minutes(10);
  tool("a", "t1");
  on("b", "SubagentStop", { agent_type: "Explore" });
  minutes(16);
  assert.equal(task().state, "working");
  assert.equal(task().sessionId, "a");
});

test("a result that arrives after Stop does not reopen the turn", () => {
  tool("a", "t1");
  on("a", "Stop", { message: "bye" });
  done("a", "t1");
  assert.equal(task().state, "finished");
  mock.timers.tick(10_000);
  assert.equal(task().state, "idle");
  tool("a", "t2");
  done("a", "t2");
  assert.equal(task().state, "working", "the next turn's results count");
});

test("a turn only the timer closed is logged, with the agent and nothing of the session", () => {
  tool("a", "t1", "cargo build");
  mock.timers.tick(QUIET_TOOL_MS);
  on("b", "UserPromptSubmit", { prompt: "secret plans" });
  mock.timers.tick(QUIET_MS);
  const lines = sent("log_line").map((x) => x.message).filter((m) => m.startsWith("agents.turn_closed_by_silence"));
  assert.deepEqual(lines, [
    `agents.turn_closed_by_silence ok agent=${CLAUDE} tool_running=true`,
    `agents.turn_closed_by_silence ok agent=${CLAUDE} tool_running=false`,
  ]);
  on("c", "UserPromptSubmit", { prompt: "go" });
  on("c", "Stop", { message: "done" });
  mock.timers.tick(QUIET_MS);
  assert.equal(sent("log_line").filter((x) => x.message.startsWith("agents.turn_closed_by_silence")).length, 2, "a Stop is not a silence");
});

test("real subagents are counted per session; Claude Code's helpers never are", () => {
  on("a", "UserPromptSubmit", { prompt: "go" });
  on("a", "SubagentStart", { agent_type: "Explore" });
  on("a", "SubagentStart", { agent_type: "general-purpose" });
  on("b", "SubagentStart", { agent_type: "Explore" });
  assert.equal(Sessions.subagentCount(CLAUDE, "a"), 2);
  assert.equal(Sessions.subagentCount(CLAUDE, "b"), 1);
  on("a", "SubagentStop", { agent_type: "" });
  assert.equal(Sessions.subagentCount(CLAUDE, "a"), 2, "a helper's stop is not a subagent's");
  on("a", "SubagentStop", { agent_type: "Explore" });
  on("a", "SubagentStop", { agent_type: "Explore" });
  on("a", "SubagentStop", { agent_type: "Explore" });
  assert.equal(Sessions.subagentCount(CLAUDE, "a"), 0, "never below zero");
  on("b", "UserPromptSubmit", { prompt: "next" });
  assert.equal(Sessions.subagentCount(CLAUDE, "b"), 0, "a new prompt starts from none");
  assert.equal(Sessions.subagentCount(CLAUDE, null), 0);
});

test("the log says where a session starts from and counts only real subagents, with no text of theirs", () => {
  on("a", "SessionStart", { source: "resume" });
  on("b", "SessionStart", { source: "compact" });
  on("c", "SessionStart", { source: "C:/Users/me/secret" });
  on("d", "SessionStart");
  on("a", "SubagentStop", { agent_type: "" });
  on("a", "SubagentStop", { agent_type: "Explore" });
  const lines = sent("log_line").map((x) => x.message).filter((m) => /^agents\.(session_start|subagent_stop) /.test(m));
  assert.deepEqual(lines, [
    `agents.session_start ok source=resume agent=${CLAUDE}`,
    `agents.session_start ok source=compact agent=${CLAUDE}`,
    `agents.session_start ok source=other agent=${CLAUDE}`,
    `agents.session_start ok source=none agent=${CLAUDE}`,
    `agents.subagent_stop ok type=real agent=${CLAUDE}`,
  ]);
});

test("sessions are remembered up to a limit", () => {
  for (let i = 0; i < 500; i++) tool(`s${i}`, "t");
  assert.ok(Sessions.size <= 64);
});

// ── A request over a card that holds the island (UX-03) ───────────────────────

const request = (id) => on("a", "PermissionRequest", { request_id: id, tool_name: "Bash", tool_input: { command: "ls" } });

for (const view of ["update", "whatsNew", "tutorial", "recap"]) {
  test(`a permission comes up over the ${view} card, which is back afterwards`, () => {
    State.mode = "expanded";
    State.view = view;
    request("r1");
    assert.equal(State.pendingApproval?.requestId, "r1");
    assert.deepEqual(asked, ["alert:approval"]);
    assert.equal(State.endApproval(), view);
  });
}

test("a permission comes up on a pinned island, which stays pinned", () => {
  State.mode = "expanded";
  State.isPinned = true;
  request("r1");
  request("r2");
  assert.equal(State.pendingApproval?.requestId, "r1");
  State.endApproval();
  assert.equal(State.pendingApproval?.requestId, "r2");
  State.endApproval();
  assert.equal(State.isPinned, true);
});

test("the window picker is back after a permission", () => {
  const picker = { choices: [], choose: async () => {} };
  Object.assign(State, { mode: "expanded", view: "note", sessionWindowPicker: picker });
  request("r1");
  State.sessionWindowPicker = null; // as the island does when it leaves the note
  assert.equal(State.endApproval(), "note");
  assert.equal(State.sessionWindowPicker, picker);
  State.sessionWindowPicker = null;
});

test("a permission waits for the task editor, not for an update that opens after it", async () => {
  State.mode = "expanded";
  State.view = "tasks";
  request("r1");
  assert.equal(State.pendingApproval, null);
  State.view = "update";
  State.notify();
  await settle();
  assert.equal(State.pendingApproval?.requestId, "r1");
  assert.deepEqual(sent("approval_decline"), []);
});
