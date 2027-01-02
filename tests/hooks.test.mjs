// Claude Code hook events → island state (src/island/hooks.ts), driven through
// the real bridge: events come in the way Rust emits them, and what the island
// answers is read from the commands it invokes.

import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { calls, emit, sent } from "./tauri.mjs";
import { registerHookHandlers, restoreAlertFocus } from "../src/island/hooks.ts";
import { DEFAULT_SETTINGS, State } from "../src/core/state.ts";
import { Sessions } from "../src/island/sessions.ts";
import { Bridge } from "../src/core/bridge.ts";
import { Sound } from "../src/core/sound.ts";
import { setLanguage } from "../src/i18n/i18n.ts";
import { Notices } from "../src/core/notifications.ts";
import { sessionTarget } from "../src/core/session-target.ts";
import { completionText } from "../src/core/agent-message.ts";

const CLAUDE = "integration_claude";
const SPOTIFY = "integration_spotify";

/** What the handler asked the island to do, in order. */
let asked;
const island = {
  alert: (view) => asked.push(`alert:${view}`),
  setView: (view) => asked.push(`setView:${view}`),
  reveal: () => asked.push("reveal"),
  dropPin: () => asked.push("dropPin"),
};
registerHookHandlers(island);

const hook = (payload) => emit("hook", payload);
const task = (id = CLAUDE) => State.tasks.find((t) => t.id === id);
const seconds = (n) => mock.timers.tick(n * 1000);


/** The request on the card, without the moment it arrived (which the clock decides). */
function card() {
  const { arrivedAt, ...rest } = State.pendingApproval ?? {};
  assert.equal(typeof arrivedAt, "number");
  return rest;
}

test("a completion in the foreground uses a compact hint and preserves its history",async context=>{
  context.mock.method(Bridge,"completionInForeground",async()=>true);
  island.showCompactCompletion=(id,text,notice)=>asked.push(`compact:${text}`);
  hook({hook_event_name:"Stop",session_id:"foreground",message:"Ready here"});
  await new Promise(setImmediate);
  assert.deepEqual(asked,["compact:Ready here"]);
  assert.ok(Notices.items.some(item=>item.detail==="Ready here"));
});
test("an end seen in the terminal already in front makes no chime; one behind it does",async context=>{
  const sounds=context.mock.method(Sound,"play",()=>{});
  let front=true;
  context.mock.method(Bridge,"completionInForeground",async()=>front);
  island.showCompactCompletion=()=>{};
  hook({hook_event_name:"Stop",session_id:"chime-front",message:"Seen there"});
  await new Promise(setImmediate);
  assert.equal(sounds.mock.calls.filter(c=>c.arguments[0]==="finish").length,0);
  front=false;
  hook({hook_event_name:"Stop",session_id:"chime-behind",message:"Not seen"});
  await new Promise(setImmediate);
  assert.equal(sounds.mock.calls.filter(c=>c.arguments[0]==="finish").length,1);
});
test("a failed foreground lookup retains the normal completion alert",async context=>{
  context.mock.method(Bridge,"completionInForeground",async()=>{throw Error("unavailable")});
  hook({hook_event_name:"Stop",session_id:"foreground-failure",message:"Ready elsewhere"});
  await new Promise(setImmediate);
  assert.deepEqual(asked,["alert:finished"]);
});
test("a foreground lookup slower than 300ms still produces the compact completion",async context=>{
  let resolve;context.mock.method(Bridge,"completionInForeground",()=>new Promise(done=>{resolve=done}));
  island.showCompactCompletion=(id,text)=>asked.push(`compact:${text}`);
  hook({hook_event_name:"Stop",session_id:"slow-foreground",message:"Slow but visible"});
  seconds(.5);resolve(true);await new Promise(setImmediate);
  assert.deepEqual(asked,["compact:Slow but visible"]);
});
test("a foreground result from an earlier turn cannot display a stale completion",async context=>{
  let resolve;context.mock.method(Bridge,"completionInForeground",()=>new Promise(done=>{resolve=done}));
  island.showCompactCompletion=()=>asked.push("stale-compact");
  hook({hook_event_name:"Stop",session_id:"stale-foreground",message:"Old reply"});
  hook({hook_event_name:"UserPromptSubmit",session_id:"stale-foreground",prompt:"Next task"});
  asked=[];resolve(true);await new Promise(setImmediate);assert.deepEqual(asked,[]);
});

beforeEach(() => {
  for (const item of [...Notices.items]) Notices.remove(item.id);
  Notices.finishPresentation();
  setLanguage("en");
  mock.timers.enable({ apis: ["setTimeout"] });
  asked = [];
  calls.length = 0;
  State.tasks = [];
  State.focusId = null;
  State.mode = "hidden";
  State.view = "overview";
  State.paused = false;
  State.isPinned = false;
  State.pendingApproval = null;
  State.completionCard = null;
  State.approvalQueue = [];
  State.focusBeforeApproval = null;
  State.settings = { ...DEFAULT_SETTINGS };
  State.loadIntegrationTasks();
});

// hooks.ts keeps timer handles between events: the 110 s approval timeout, and
// one 10 s return to idle per pill that has stopped. Letting every timer fire
// before the reset clears them all; otherwise the next test would cancel a timer
// that belongs to a mock clock that no longer exists.
afterEach(() => {
  // The sessions of one test, and their long timers, are not the next one's.
  Sessions.clear();
  mock.timers.runAll();
  mock.timers.reset();
});

// ── Paused ────────────────────────────────────────────────────────────────────

test("a completion into an already open island stays pending until missed or acknowledged", async () => {
  State.mode = "expanded";
  State.view = "overview";
  State.setFocus(CLAUDE);
  hook({ hook_event_name: "Stop", session_id: "visible-history", message: "Visible completion for history" });
  const item = Notices.items.find(x => x.detail === "Visible completion for history");
  await new Promise(setImmediate);

  assert.ok(item);
  await new Promise(setImmediate);

  assert.equal(Notices.isUnread(item), false);
  Notices.acknowledge("finished", CLAUDE);
  Notices.finishPresentation();
  await new Promise(setImmediate);

  assert.equal(Notices.items.find(x => x.id === item.id).read, true);
});

test("a paused island hands a permission request straight back to the terminal", () => {
  State.paused = true;
  hook({ hook_event_name: "PermissionRequest", request_id: "r1", tool_name: "Bash" });
  assert.deepEqual(sent("approval_decline"), [{ requestId: "r1", reason: "paused" }]);
  assert.deepEqual(sent("approval_ack"), []);
  assert.equal(State.pendingApproval, null);
  assert.equal(task().state, "idle");
});

test("a paused island ignores every other event", () => {
  State.paused = true;
  hook({ hook_event_name: "SessionStart", cwd: "C:\\Users\\me\\proj" });
  assert.equal(task().name, "Claude Code");
  assert.deepEqual(asked, []);
  assert.deepEqual(calls, []);
});

// ── Session and work events ───────────────────────────────────────────────────

test("a new prompt brings its agent forward from Spotify", () => {
  State.settings.activeIntegrations = [SPOTIFY];
  State.loadIntegrationTasks();
  State.setFocus(SPOTIFY);
  hook({ hook_event_name: "UserPromptSubmit", session_id: "claude-1", cwd: "C:\\work", prompt: "Hola" });
  assert.equal(State.focusTask?.id, CLAUDE);
});

test("a pending request owns the visible character and returns to Spotify afterward", () => {
  State.settings.activeIntegrations = [SPOTIFY];
  State.loadIntegrationTasks();
  State.setFocus(SPOTIFY);
  hook({ hook_event_name: "PermissionRequest", request_id: "music-r1", tool_name: "Bash" });
  assert.equal(State.focusTask?.id, CLAUDE);
  State.endApproval();
  assert.equal(State.focusTask?.id, SPOTIFY);
});

test("a session names the pill after its folder and reveals the island", () => {
  hook({ hook_event_name: "SessionStart", cwd: "C:\\Users\\me\\proj\\" });
  assert.equal(task().name, "proj");
  assert.equal(task().sessionCwd, "C:\\Users\\me\\proj\\");
  assert.deepEqual(asked, ["reveal"]);
});

test("a prompt sent while the finished card shows takes the card back to the overview", () => {
  hook({ hook_event_name: "SessionStart", cwd: "/p/proj" });
  State.setFocus(CLAUDE);
  State.mode = "expanded";
  State.view = "finished";
  asked = [];
  hook({ hook_event_name: "UserPromptSubmit", cwd: "/p/proj", prompt: "one more thing" });
  assert.ok(asked.includes("setView:overview"));
});

test("a project folder gives its name, and no folder is a Session", () => {
  hook({ hook_event_name: "SessionStart", cwd: "/home/me/my-project" });
  assert.equal(task().name, "my-project");
  hook({ hook_event_name: "SessionStart" });
  assert.equal(task().name, "Session");
});

test("a work event leaves an island that is already showing where it is", () => {
  State.mode = "compact";
  hook({ hook_event_name: "SessionStart", cwd: "/p" });
  assert.deepEqual(asked, []);
});

test("a submitted prompt shows as thinking, with the prompt as the step", () => {
  hook({ hook_event_name: "UserPromptSubmit", cwd: "/p", prompt: "x".repeat(80) });
  assert.equal(task().state, "thinking");
  assert.deepEqual(task().steps, ["x".repeat(60)]);
  hook({ hook_event_name: "UserPromptSubmit", cwd: "/p", message: "older field" });
  assert.equal(task().steps.at(-1), "older field");
});

test("a tool call shows as working, labelled with what it acts on", () => {
  const step = (tool_name, tool_input) => {
    hook({ hook_event_name: "PreToolUse", cwd: "/p", tool_name, tool_input });
    return task().steps.at(-1);
  };
  assert.equal(step("Bash", { command: "npm run build" }), "Runs · npm run build");
  assert.equal(task().state, "working");
  assert.equal(step("Bash", { command: "c".repeat(50) }), `Runs · ${"c".repeat(40)}`);
  assert.equal(step("Read", { file_path: "C:\\Users\\me\\proj\\.env" }), "Reads · .env");
  assert.equal(step("Grep", { pattern: "x", path: "src/island/" }), "Searches · island");
  assert.equal(step("WebSearch", { query: "tauri" }), "Searches the web · tauri");
  assert.equal(step("Foo", {}), "Foo");
  assert.equal(step(undefined, undefined), "Tool");
});

test("only the last 20 steps are kept", () => {
  for (let i = 0; i < 25; i++) {
    hook({ hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command: `c${i}` } });
  }
  assert.equal(task().steps.length, 20);
  assert.equal(task().steps.at(-1), "Runs · c24");
  assert.equal(task().stepIndex, 19);
});

test("a failed tool call and subagents leave their own steps", () => {
  hook({ hook_event_name: "PostToolUseFailure" });
  hook({ hook_event_name: "SubagentStart" });
  hook({ hook_event_name: "SubagentStop" });
  assert.deepEqual(task().steps, ["⚠ failed", "+ subagent", "• subagent done"]);
  assert.equal(task().state, "working");
});

test("a notification is a rate limit, a question, or nothing", () => {
  hook({ hook_event_name: "Notification", message: "Just so you know." });
  assert.equal(task().state, "idle");
  hook({ hook_event_name: "Notification", message: "Shall I continue?" });
  assert.equal(task().state, "question");
  assert.deepEqual(task().steps, ["Shall I continue?"]);
  hook({ hook_event_name: "Notification", message: "Usage Rate Limit reached" });
  assert.equal(task().state, "ratelimit");
  hook({ hook_event_name: "Notification", message: "Limite d'utilisation atteinte" });
  assert.equal(task().state, "ratelimit");
});

test("an unknown event changes nothing", () => {
  hook({ hook_event_name: "SomethingNew", cwd: "/p" });
  assert.equal(task().state, "idle");
  assert.equal(task().name, "Claude Code");
  assert.deepEqual(asked, []);
});

// ── Stop ──────────────────────────────────────────────────────────────────────

test("a repeated Antigravity Stop enriches an accepted notification without alerting twice", () => {
  const payload = { hook_event_name: "Stop", nubo_agent: "antigravity", session_id: "ag-duplicate", cwd: "C:/project" };
  hook(payload);
  const notice = Notices.items[0];
  assert.equal(notice.detail, completionText(task("agent_antigravity"), task("agent_antigravity").finalLine));
  Notices.acknowledge("finished", "agent_antigravity");
  const alerts = asked.length;
  seconds(12);
  hook({ ...payload, last_assistant_message: "Actual final answer" });
  assert.equal(Notices.items.length, 1);
  assert.equal(Notices.items[0].id, notice.id);
  assert.equal(Notices.items[0].read, true);
  assert.equal(Notices.items[0].detail, "Actual final answer");
  assert.equal(asked.length, alerts);
  hook({ hook_event_name: "UserPromptSubmit", nubo_agent: "antigravity", session_id: "ag-duplicate", cwd: "C:/project" });
  hook({ ...payload, last_assistant_message: "Actual final answer" });
  assert.equal(Notices.items.length, 2, "a genuine new turn gets its own notification");
  assert.equal(Notices.items.filter(x => !x.read).length, 1);
});

test("history freezes the same fallback text as the completion card", () => {
  hook({ hook_event_name: "PreToolUse", session_id: "fallback-history", cwd: "C:/project", tool_name: "Bash", tool_input: { command: "npm test" } });
  hook({ hook_event_name: "Stop", session_id: "fallback-history", cwd: "C:/project" });
  const detail = Notices.items[0].detail;
  assert.ok(detail.length);
  assert.equal(detail, completionText(task(), task().finalLine));
  hook({ hook_event_name: "PreToolUse", session_id: "fallback-history", cwd: "C:/project", tool_name: "Read", tool_input: { file_path: "next.ts" } });
  assert.equal(Notices.items[0].detail, detail);
});

test("a finished card keeps its terminal origin when another Claude session sends work", () => {
  hook({ hook_event_name: "Stop", session_id: "first-session", cwd: "C:/projects/first", message: "done" });
  hook({ hook_event_name: "PreToolUse", session_id: "second-session", cwd: "C:/projects/second", tool_name: "Bash" });
  assert.equal(task().sessionId, "second-session");
  const target = sessionTarget(task(), "finished", null);
  assert.equal(target.sessionId, "first-session");
  assert.equal(target.path, "C:/projects/first");
});

test("a finished session opens the finished view, then goes idle after 10 s", async () => {
  hook({ hook_event_name: "Stop", message: "done" });
  await new Promise(setImmediate);

  assert.equal(task().state, "finished");
  await new Promise(setImmediate);

  assert.deepEqual(task().steps, ["done"]);
  await new Promise(setImmediate);

  assert.deepEqual(asked, ["alert:finished"]);
  seconds(9.9);
  await new Promise(setImmediate);

  assert.equal(task().state, "finished");
  seconds(0.1);
  await new Promise(setImmediate);

  assert.equal(task().state, "idle");
});

test("an alert on an island that is already open only switches its view", async () => {
  State.mode = "expanded";
  hook({ hook_event_name: "Stop" });
  await new Promise(setImmediate);

  assert.deepEqual(asked, ["setView:finished"]);
});

test("agent completions cannot replace an unanswered update or weekly recap", () => {
  for (const view of ["update", "recap"]) {
    State.mode = "expanded";
    State.view = view;
    hook({ hook_event_name: "Stop" });
    assert.deepEqual(asked, []);
    assert.equal(State.view, view);
  }
});

test("a session finishing behind another pill only badges its own, for 10 s", () => {
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "Stop" });
  assert.deepEqual(asked, []);
  assert.equal(task().pillBadge, "finished");
  seconds(10);
  assert.equal(task().pillBadge, null);
});

test("alertsFromAllPills: unfocused pill alert opens the island and restores focus after 10 s", async () => {
  State.settings.alertsFromAllPills = true;
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "Stop" });
  await new Promise(setImmediate);

  assert.equal(State.focusId, "integration_claude");
  await new Promise(setImmediate);

  assert.deepEqual(asked, ["alert:finished"]);
  seconds(10);
  await new Promise(setImmediate);

  assert.equal(State.focusId, "integration_n8n");
  State.settings.alertsFromAllPills = false;
});

test("alertsFromAllPills: while the island is open the alert's pill keeps the front", async () => {
  State.settings.alertsFromAllPills = true;
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "Stop" });
  await new Promise(setImmediate);
  State.mode = "expanded";
  seconds(10);
  // The finished card still names the pill that finished; closing gives n8n back.
  assert.equal(State.focusId, "integration_claude");
  restoreAlertFocus();
  assert.equal(State.focusId, "integration_n8n");
});

test("a failed stop shows the error view, or the error badge behind another pill", () => {
  hook({ hook_event_name: "StopFailure" });
  assert.equal(task().state, "error");
  assert.deepEqual(asked, ["alert:error"]);
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "StopFailure" });
  assert.equal(task().pillBadge, "error");
});

test("the end of a session puts the pill back as it was", () => {
  hook({ hook_event_name: "PreToolUse", cwd: "/p/proj", tool_name: "Bash", tool_input: { command: "ls" } });
  hook({ hook_event_name: "SessionEnd", cwd: "/p/proj" });
  assert.equal(task().state, "idle");
  assert.equal(task().name, "Claude Code");
  assert.deepEqual(task().steps, []);
});

// Stop arms a 10 s timer that puts the pill back to idle. It used to be armed
// and forgotten, so a prompt submitted inside that window showed as thinking and
// was then put back to idle mid-work when the old timer fired.
test("a new turn within 10 s of a stop is not put back to idle", () => {
  hook({ hook_event_name: "Stop" });
  seconds(1);
  hook({ hook_event_name: "UserPromptSubmit", prompt: "next" });
  seconds(10);
  assert.equal(task().state, "thinking");
});

// ── Other agents ──────────────────────────────────────────────────────────────

test("a tagged agent gets its own pill next to Claude Code's", () => {
  hook({ hook_event_name: "PreToolUse", cwd: "/p/proj", nubo_agent: "gemini", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(State.tasks[0].id, CLAUDE);
  assert.equal(State.tasks[1].id, "agent_gemini");
  const agent = task("agent_gemini");
  assert.equal(agent.name, "Gemini CLI");
  assert.equal(agent.source, "agent");
  assert.equal(agent.state, "working");
  assert.deepEqual(agent.steps, ["Runs · ls"]);
  assert.match(agent.color, /^#[0-9A-F]{6}$/);
  // Claude Code's own pill is not the one that moved.
  assert.equal(task().name, "Claude Code");
  assert.equal(task().state, "idle");
});

test("an invalid or reserved agent tag falls back to the Claude Code pill", () => {
  for (const tag of ["claude", "Gemini", "has space", "a".repeat(25), ""]) {
    hook({ hook_event_name: "SessionStart", cwd: "/p/proj", nubo_agent: tag });
  }
  assert.equal(State.tasks.some((t) => t.id.startsWith("agent_")), false);
  assert.equal(task().name, "proj");
});

test("an agent's pill goes away when its session ends, or 10 s after it stops", () => {
  hook({ hook_event_name: "SessionStart", nubo_agent: "gemini" });
  hook({ hook_event_name: "SessionEnd", nubo_agent: "gemini" });
  assert.equal(task("agent_gemini"), undefined);

  hook({ hook_event_name: "SessionStart", nubo_agent: "gemini" });
  hook({ hook_event_name: "Stop", nubo_agent: "gemini" });
  assert.equal(task("agent_gemini").state, "finished");
  seconds(10);
  assert.equal(task("agent_gemini"), undefined);
});

test("an agent's permission request is declined, never shown as Claude Code's", () => {
  for (const agent of ["gemini", "antigravity", "cursor", "amp", "hermes", "my-tool"]) {
    calls.length = 0;
    hook({ hook_event_name: "PermissionRequest", request_id: "r1", nubo_agent: agent, tool_name: "Bash" });
    assert.deepEqual(sent("approval_decline"), [{ requestId: "r1", reason: "unsupported" }], agent);
    assert.deepEqual(sent("approval_ack"), [], agent);
    assert.equal(State.pendingApproval, null, agent);
  }
});

test("an Antigravity command Nubo puts on the card waits there on its own pill", () => {
  State.focusId = CLAUDE;
  // The event itself comes first, as for any agent; then the card (pipe.rs).
  const payload = {
    session_id: "s1", nubo_agent: "antigravity", nubo_kind: "agy_pre_tool",
    tool_name: "run_command", tool_input: { command: "npm install" },
  };
  hook({ ...payload, hook_event_name: "PreToolUse" });
  assert.equal(State.pendingApproval, null);
  hook({ ...payload, hook_event_name: "PermissionRequest", request_id: "a1" });
  assert.deepEqual(card(), {
    requestId: "a1", sessionId: "s1", pillId: "agent_antigravity", tool: "run_command",
    command: "run_command · npm install",
  });
  assert.deepEqual(sent("approval_ack"), [{ requestId: "a1" }]);
  assert.deepEqual(sent("approval_decline"), []);
  assert.equal(task("agent_antigravity").state, "approval");
  assert.equal(State.focusId, "agent_antigravity");
  // Antigravity gave up, or Nubo's wait ran out: the card goes.
  emit("approval-expired", "a1");
  assert.equal(State.pendingApproval, null);
});

test("a legacy Codex permission request releases the relay without an alert or sound", (context) => {
  const sound = context.mock.method(Sound, "play", () => {});
  State.setFocus(CLAUDE);
  hook({
    hook_event_name: "PermissionRequest", request_id: "old-codex-request", session_id: "s1",
    nubo_agent: "codex", tool_name: "Bash", tool_input: { command: "npm test" },
  });
  assert.deepEqual(sent("approval_decline"), [{ requestId: "old-codex-request", reason: "unsupported" }]);
  assert.deepEqual(sent("approval_ack"), []);
  assert.equal(State.pendingApproval, null);
  assert.equal(State.focusId, CLAUDE);
  assert.deepEqual(asked, []);
  assert.equal(sound.mock.calls.length, 0);
});

test("Copilot CLI, Muse Code and OpenCode get the card on their own pill", () => {
  for (const agent of ["copilot", "muse", "opencode"]) {
    State.pendingApproval = null;
    State.focusId = CLAUDE;
    calls.length = 0;
    asked = [];
    hook({
      hook_event_name: "PermissionRequest", request_id: `r-${agent}`, session_id: "s1",
      nubo_agent: agent, tool_name: "Bash", tool_input: { command: "npm publish" },
    });
    const id = `agent_${agent}`;
    assert.deepEqual(card(), {
      requestId: `r-${agent}`, sessionId: "s1", pillId: id, tool: "Bash", command: "Bash · npm publish",
    });
    assert.deepEqual(sent("approval_ack"), [{ requestId: `r-${agent}` }]);
    assert.deepEqual(sent("approval_decline"), []);
    // The same card as Claude Code's: it comes up and its pill comes to the
    // front, even from behind Claude Code's pill (unified with Mac #120).
    assert.equal(task(id).state, "approval");
    assert.equal(State.focusId, id);
    assert.deepEqual(asked, ["alert:approval"]);
    // Claude Code's pill is untouched, and comes back once the card goes.
    assert.equal(task().state, "idle");
    assert.equal(task().pillBadge ?? null, null);
    State.endApproval();
    assert.equal(State.focusId, CLAUDE);
  }
});

test("an agent's turn ending takes its card down and gives the front back", () => {
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", nubo_agent: "copilot", tool_name: "Bash" });
  assert.equal(State.focusId, "agent_copilot");
  asked = [];
  hook({ hook_event_name: "Stop", session_id: "s1", nubo_agent: "copilot" });
  seconds(2);
  assert.equal(State.pendingApproval, null);
  assert.equal(State.focusId, "integration_n8n");
  // The stop no longer has the front: its pill is badged, the view is not taken.
  assert.equal(task("agent_copilot").pillBadge, "finished");
  assert.ok(!asked.includes("alert:finished"));
});

test("an agent's card comes up at once when its pill has the focus", () => {
  hook({ hook_event_name: "SessionStart", session_id: "s1", nubo_agent: "copilot" });
  State.setFocus("agent_copilot");
  asked = [];
  hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", nubo_agent: "copilot", tool_name: "Bash" });
  assert.deepEqual(asked, ["alert:approval"]);
});

test("only Claude Code's questions become a question card", () => {
  hook({
    hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", nubo_agent: "copilot",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] },
  });
  assert.equal(State.pendingApproval.questions, undefined);
  assert.equal(task("agent_copilot").state, "approval");
});

test("the end of the turn takes a waiting card down and releases the relay", () => {
  for (const end of ["Stop", "StopFailure", "UserPromptSubmit", "SessionEnd", "Interrupt"]) {
    State.pendingApproval = null;
    calls.length = 0;
    hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", nubo_agent: "copilot", tool_name: "Bash" });
    // Another session's turn ending changes nothing.
    hook({ hook_event_name: end, session_id: "other", nubo_agent: "copilot" });
    assert.equal(State.pendingApproval?.requestId, "r1", end);
    hook({ hook_event_name: end, session_id: "s1", nubo_agent: "copilot" });
    if (end === "Stop") seconds(2);
    assert.equal(State.pendingApproval, null, end);
    assert.deepEqual(sent("approval_decline"), [{ requestId: "r1", reason: "settled" }], end);
    mock.timers.runAll();
  }
});

test("a card the relay stopped waiting for goes, and the next request gets its card (#857)", () => {
  hook({ hook_event_name: "PermissionRequest", request_id: "r1", session_id: "s1", tool_name: "Bash" });
  // Another request's expiry leaves this card alone.
  emit("approval-expired", "r0");
  assert.equal(State.pendingApproval?.requestId, "r1");
  emit("approval-expired", "r1");
  assert.equal(State.pendingApproval, null);
  hook({ hook_event_name: "PermissionRequest", request_id: "r2", session_id: "s1", tool_name: "Bash" });
  assert.equal(State.pendingApproval?.requestId, "r2");
  assert.deepEqual(sent("approval_decline"), []);
  // r1's 110 s timer was cancelled: it doesn't take r2's card down.
  seconds(100);
  assert.equal(State.pendingApproval?.requestId, "r2");
});

test("Codex's Interrupt puts its pill back to idle", () => {
  hook({ hook_event_name: "UserPromptSubmit", session_id: "s1", nubo_agent: "codex", prompt: "go" });
  assert.equal(task("agent_codex").state, "thinking");
  hook({ hook_event_name: "Interrupt", session_id: "s1", nubo_agent: "codex" });
  assert.equal(task("agent_codex").state, "idle");
});

test("Hermes says where a gateway session comes from", () => {
  hook({ hook_event_name: "SessionStart", nubo_agent: "hermes", platform: "telegram" });
  assert.deepEqual(task("agent_hermes").steps, ["Telegram"]);
  hook({ hook_event_name: "SessionEnd", nubo_agent: "hermes" });
  hook({ hook_event_name: "SessionStart", nubo_agent: "hermes", platform: "cli" });
  assert.deepEqual(task("agent_hermes").steps, []);
});

test("an agent's last words show when it stops", () => {
  hook({ hook_event_name: "SessionStart", nubo_agent: "hermes" });
  hook({ hook_event_name: "Stop", nubo_agent: "hermes", last_assistant_message: "All done, tests pass." });
  assert.deepEqual(task("agent_hermes").steps, ["All done, tests pass."]);
});

test("a Claude Desktop session gets the Claude Desktop pill, in its colour (Mac #191)", () => {
  hook({ hook_event_name: "SessionStart", cwd: "C:\\p\\proj", session_id: "d1", nubo_agent: "claude-desktop" });
  const desktop = task("agent_claude-desktop");
  assert.equal(desktop.color, "#D97757");
  assert.equal(desktop.sessionId, "d1");
  assert.equal(task().state, "idle");
  // Its permission requests get an approval card on the island (#328).
  hook({ hook_event_name: "PermissionRequest", request_id: "r1", nubo_agent: "claude-desktop", tool_name: "Bash", tool_input: { command: "npm test" } });
  assert.equal(State.pendingApproval?.requestId, "r1");
  assert.equal(State.pendingApproval?.pillId, "agent_claude-desktop");
  assert.equal(sent("approval_ack").length, 1);
});

test("Claude Desktop AskUserQuestion gets a question card on the island (#328)", () => {
  hook({ hook_event_name: "SessionStart", cwd: "C:\\p\\proj", session_id: "d2", nubo_agent: "claude-desktop" });
  hook({
    hook_event_name: "PermissionRequest",
    request_id: "q1",
    nubo_agent: "claude-desktop",
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: [
        {
          question: "Proceed?",
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ],
    },
  });
  assert.equal(State.pendingApproval?.requestId, "q1");
  assert.equal(State.pendingApproval?.pillId, "agent_claude-desktop");
  assert.ok(State.pendingApproval?.questions);
  assert.equal(sent("approval_ack").length, 1);
});

// ── Main tool and Cursor ──────────────────────────────────────────────────────

test("Claude Code in Cursor's terminal works on the Cursor pill, made for the session", () => {
  hook({ hook_event_name: "SessionStart", cwd: "/p/proj", session_id: "s9", term_editor: "cursor" });
  hook({ hook_event_name: "PreToolUse", cwd: "/p/proj", term_editor: "cursor", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(task("agent_cursor").state, "working");
  assert.equal(task("agent_cursor").sessionId, "s9");
  assert.equal(task().state, "idle");
  hook({ hook_event_name: "SessionEnd", term_editor: "cursor" });
  assert.equal(task("agent_cursor"), undefined);
});

test("with another main tool, Claude Code's pill comes for the session and goes after", () => {
  State.settings.mainPill = "agent_codex";
  State.loadIntegrationTasks();
  assert.equal(task(), undefined);
  hook({ hook_event_name: "SessionStart", cwd: "/p/proj" });
  assert.equal(task().name, "proj");
  assert.equal(State.tasks[0].id, "agent_codex");
  hook({ hook_event_name: "SessionEnd" });
  assert.equal(task(), undefined);
});

test("the main tool's agent sessions put it back as it was, never take it away", () => {
  State.settings.mainPill = "agent_codex";
  State.loadIntegrationTasks();
  hook({ hook_event_name: "SessionStart", nubo_agent: "codex" });
  hook({ hook_event_name: "Stop", nubo_agent: "codex" });
  seconds(2);
  seconds(10);
  assert.equal(task("agent_codex").state, "idle");
  assert.equal(task("agent_codex").name, "Codex");
});

const codexHook = (hook_event_name, session_id = "s1", turn_id = "t1", extra = {}) =>
  hook({ nubo_agent: "codex", hook_event_name, session_id, turn_id, ...extra });

test("a Claude Code response carries its terminal target even when Nubo missed the start", () => {
  hook({ hook_event_name: "Stop", session_id: "warp-session", cwd: "C:/projects/Praxia",
    last_assistant_message: "Done." });
  assert.equal(task().sessionId, "warp-session");
  assert.equal(task().sessionCwd, "C:/projects/Praxia");
  assert.equal(task().name, "Praxia");
});

test("Codex continuing after Stop keeps working and never raises a completed card", () => {
  codexHook("UserPromptSubmit");
  State.setFocus("agent_codex");
  asked = [];
  codexHook("Stop");
  seconds(1);
  codexHook("PreToolUse");
  seconds(15);
  assert.equal(task("agent_codex").state, "working");
  assert.ok(!asked.includes("alert:finished"));
});

test("a background session and a legacy permission event cannot cancel a Codex response alert", async () => {
  codexHook("UserPromptSubmit");
  State.mode = "hidden";
  asked = [];
  codexHook("Stop", "s1", "t1", { last_assistant_message: "Done." });
  seconds(1);
  codexHook("SessionStart", "background", "aux");
  codexHook("UserPromptSubmit", "background", "aux");
  codexHook("PermissionRequest", "s1", "t1", { request_id: "late-permission" });
  seconds(1);
  await new Promise(setImmediate);

  assert.deepEqual(asked, ["alert:finished"]);
  await new Promise(setImmediate);

  assert.deepEqual(sent("approval_decline"), [{ requestId: "late-permission", reason: "unsupported" }]);
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").sessionId, "s1");
  codexHook("Interrupt", "background", "aux");
  codexHook("SessionEnd", "background", "aux");
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").state, "finished");
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").finalLine, "Done.");
});

test("another Codex thread or an older turn cannot finish the active turn", () => {
  codexHook("UserPromptSubmit", "s1", "t2");
  State.setFocus("agent_codex");
  asked = [];
  codexHook("Stop", "s1", "t1");
  codexHook("Stop", "s2", "t1");
  codexHook("SessionEnd", "s2", "t1");
  seconds(17);
  assert.equal(task("agent_codex").state, "thinking");
  assert.equal(task("agent_codex").sessionId, "s1");
  assert.ok(!asked.includes("alert:finished"));
});

test("Codex completion keeps the response and session after the alert expires", async () => {
  State.settings.autoCloseInterval = 1;
  State.mode = "expanded";
  codexHook("UserPromptSubmit");
  State.setFocus("agent_codex");
  asked = [];
  codexHook("Stop", "s1", "t1", { last_assistant_message: "Done with the changes." });
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").state, "thinking");
  seconds(2);
  await new Promise(setImmediate);

  assert.deepEqual(asked, ["alert:finished"]);
  seconds(9.9);
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").state, "finished");
  seconds(0.1);
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").state, "idle");
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").sessionId, "s1");
  await new Promise(setImmediate);

  assert.equal(task("agent_codex").finalLine, "Done with the changes.");
});

test("a recorded Codex completion alerts once even when Stop is delayed", async () => {
  const result = mock.method(Bridge, "codexTurnResult", async () => ({ event: "Stop", message: "Done" }));
  try {
    codexHook("UserPromptSubmit", "missed-stop", "complete-me");
    State.setFocus("agent_codex");
    asked = [];
    seconds(4);
    await Promise.resolve();
    await new Promise(setImmediate);

    assert.equal(task("agent_codex").state, "finished");
    codexHook("PostToolUse", "missed-stop", "complete-me");
    await new Promise(setImmediate);

    assert.equal(task("agent_codex").state, "finished");
    codexHook("Stop", "missed-stop", "complete-me");
    seconds(2);
    await new Promise(setImmediate);

    assert.deepEqual(asked, ["alert:finished"]);
  } finally {
    result.mock.restore();
  }
});

test("an accepted asynchronous Codex question alerts once, preserves its text during work and resolves on the user's reply", async () => {
  const result = mock.method(Bridge, "codexTurnResult", async () => ({ event: "UserInput", call_id: "codex-question-1", message: "Keep the notification as read?" }));
  try {
    codexHook("UserPromptSubmit", "question-chat", "question-turn");
    State.setFocus("agent_codex");
    asked = [];
    seconds(4); await Promise.resolve();
    assert.equal(task("agent_codex").inputQuestion.message, "Keep the notification as read?");
    assert.equal(State.pendingApproval, null, "questions never become approval requests");
    assert.deepEqual(asked, ["alert:question"]);
    const notice = Notices.items.find(x => x.title === "Question");
    assert.equal(notice.detail, "Keep the notification as read?");
    State.mode = "expanded";
    State.view = "question";
    codexHook("PreToolUse", "question-chat", "question-turn", { tool_name: "apply_patch" });
    assert.equal(task("agent_codex").inputQuestion.message, notice.detail);
    seconds(4); await Promise.resolve();
    assert.equal(Notices.items.filter(x => x.title === "Question").length, 1);
    assert.deepEqual(asked, ["alert:question"]);
    const reply = JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "codex-question-1", 0]), answer: "Keep it" }]);
    codexHook("UserPromptSubmit", "question-chat", "answer-turn", { prompt: `<send_user_message_question_reply>${reply}</send_user_message_question_reply>` });
    assert.equal(task("agent_codex").inputQuestion, undefined);
    assert.equal(Notices.items.find(x => x.id === notice.id).read, true);
  } finally {
    codexHook("Interrupt", "question-chat", "answer-turn");
    result.mock.restore();
  }
});

test("a fast Codex Stop does not cancel detection of an accepted asynchronous question", async () => {
  const result = mock.method(Bridge, "codexTurnResult", async () => ({ event: "UserInput", call_id: "fast-question", message: "Choose one?" }));
  try {
    codexHook("UserPromptSubmit", "fast-question-chat", "fast-turn");
    State.setFocus("agent_codex");
    codexHook("Stop", "fast-question-chat", "fast-turn", { last_assistant_message: "Waiting for your choice." });
    seconds(2);
    seconds(2); await new Promise(setImmediate);
    assert.equal(task("agent_codex").inputQuestion.id, "fast-question");
    assert.equal(asked.at(-1), "alert:question");
    seconds(10);
    assert.equal(task("agent_codex").state, "question");
  } finally {
    codexHook("Interrupt", "fast-question-chat", "fast-turn");
    result.mock.restore();
  }
});

test("a new user turn retires an old Codex question overlay without marking an unanswered notice read", () => {
  codexHook("UserPromptSubmit", "superseded-question", "first");
  State.setFocus("agent_codex");
  codexHook("UserInputRequest", "superseded-question", "first", { tool_use_id: "old-question", message: "Choose one?" });
  const notice = Notices.items.find(x => x.title === "Question");
  State.mode = "expanded";
  State.view = "question";
  codexHook("UserPromptSubmit", "superseded-question", "second", { prompt: "Continue with a different task" });
  assert.equal(task("agent_codex").inputQuestion, undefined);
  assert.equal(Notices.items.find(x => x.id === notice.id).read, false);
  codexHook("Interrupt", "superseded-question", "second");
});

test("Codex work arriving after a completion replaces the stale card", () => {
  codexHook("UserPromptSubmit");
  State.setFocus("agent_codex");
  codexHook("Stop");
  seconds(2);
  State.mode = "expanded";
  State.view = "finished";
  asked = [];
  codexHook("PostToolUse");
  assert.deepEqual(asked, ["setView:overview"]);
  seconds(16);
  assert.equal(task("agent_codex").state, "working");
});

// ── Permission requests ───────────────────────────────────────────────────────

const ask = (request_id, extra = {}) =>
  hook({
    hook_event_name: "PermissionRequest",
    request_id,
    session_id: "s1",
    cwd: "C:\\Users\\me\\proj",
    tool_name: "Write",
    tool_input: { file_path: " C:\\Users\\me\\proj\\.env ", content: "SECRET=1" },
    ...extra,
  });

test("a permission request puts the card up, says exactly what it authorises, and acknowledges", () => {
  ask("r1");
  assert.deepEqual(card(), {
    requestId: "r1",
    sessionId: "s1",
    pillId: CLAUDE,
    tool: "Write",
    command: "Write · C:\\Users\\me\\proj\\.env",
  });
  assert.deepEqual(sent("approval_ack"), [{ requestId: "r1" }]);
  assert.deepEqual(sent("approval_decline"), []);
  assert.equal(task().state, "approval");
  assert.equal(task().name, "proj");
  assert.equal(State.isPinned, true);
  assert.deepEqual(asked, ["alert:approval"]);
});

test("the card names the most specific thing the tool carries", () => {
  const target = (tool_name, tool_input) => {
    State.pendingApproval = null;
    ask("r1", { tool_name, tool_input });
    return State.pendingApproval.command;
  };
  assert.equal(target("Bash", { command: "rm -rf build", file_path: "x" }), "Bash · rm -rf build");
  assert.equal(target("WebFetch", { url: "https://example.com" }), "WebFetch · https://example.com");
  assert.equal(target("Task", { prompt: "do it" }), "Task · do it");
  assert.equal(target("Odd", { command: "   ", count: 3 }), "Odd");
  assert.equal(target(undefined, undefined), "Tool");
});

test("a request behind another pill comes to the front, and that pill comes back after (Mac #120)", () => {
  State.setFocus("integration_n8n");
  ask("r1");
  assert.deepEqual(asked, ["alert:approval"]);
  assert.equal(State.focusId, CLAUDE);
  assert.deepEqual(sent("approval_ack"), [{ requestId: "r1" }]);
  State.endApproval();
  assert.equal(State.focusId, "integration_n8n");
  assert.equal(State.isPinned, false);
  assert.equal(task().state, "working");
});

test("the pill you were on comes back after a withdrawn card too", () => {
  State.setFocus("integration_n8n");
  ask("r1");
  seconds(110);
  assert.equal(State.pendingApproval, null);
  assert.equal(State.focusId, "integration_n8n");
});

test("a pill picked while the card was up keeps the front after the answer", () => {
  State.setFocus("integration_n8n");
  ask("r1");
  State.setFocus("integration_github");
  State.endApproval();
  assert.equal(State.focusId, "integration_github");
});

test("the card shows when the island is already open, and is what it reopens on", () => {
  State.mode = "expanded";
  ask("r1");
  assert.deepEqual(asked, ["alert:approval"]);
  assert.equal(State.defaultView(), "approval");
  State.endApproval();
  assert.equal(State.defaultView(), "overview");
});

test("a question is what the island reopens on while it waits", () => {
  ask("r1", {
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] },
  });
  assert.equal(State.defaultView(), "question");
});

test("a finished or failed session behind a waiting card only badges its pill", () => {
  State.settings.activeIntegrations = ["agent_gemini"];
  State.loadIntegrationTasks();
  hook({ hook_event_name: "SessionStart", nubo_agent: "gemini" });
  ask("r1");
  asked = [];
  State.focusId = "agent_gemini";
  hook({ hook_event_name: "Stop", nubo_agent: "gemini" });
  hook({ hook_event_name: "StopFailure", nubo_agent: "gemini" });
  assert.deepEqual(asked, []);
  assert.equal(task("agent_gemini").pillBadge, "error");
});

test("a request from Claude Code in Cursor's terminal goes on the Cursor pill", () => {
  ask("r1", { term_editor: "cursor" });
  assert.equal(State.pendingApproval.pillId, "agent_cursor");
  assert.equal(task("agent_cursor").state, "approval");
  assert.equal(task("agent_cursor").name, "proj");
  assert.equal(State.focusId, "agent_cursor");
  assert.equal(task().state, "idle");
});

test("a second request is queued in line: it waits for the first card to finish (#870)", () => {
  ask("r1");
  ask("r2", { tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(State.pendingApproval.requestId, "r1");
  assert.equal(State.pendingApproval.tool, "Write");
  assert.equal(State.approvalQueue.length, 1);
  assert.equal(State.approvalQueue[0].requestId, "r2");
  assert.deepEqual(sent("approval_decline"), []);
  assert.deepEqual(sent("approval_ack"), [{ requestId: "r1" }, { requestId: "r2" }]);

  // When r1 finishes, r2 takes the card
  State.endApproval();
  assert.equal(State.pendingApproval.requestId, "r2");
  assert.equal(State.pendingApproval.tool, "Bash");
  assert.equal(State.approvalQueue.length, 0);

  // Beyond maxPending (5 total), new requests are declined
  ask("r3"); ask("r4"); ask("r5"); ask("r6");
  assert.equal(State.approvalQueue.length, 4); // r2 active + r3..r6 queued = 5 total
  ask("r7");
  assert.deepEqual(sent("approval_decline"), [{ requestId: "r7", reason: "queue_full" }]);
});

test("a request waiting in line leaves the card on screen as it is, and sounds once", (context) => {
  const sound = context.mock.method(Sound, "play", () => {});
  ask("r1");
  assert.deepEqual(sound.mock.calls.map((call) => call.arguments), [["approval"]]);
  hook({ hook_event_name: "SessionStart", session_id: "d2", nubo_agent: "copilot" });
  asked = [];
  hook({
    hook_event_name: "PermissionRequest", request_id: "q1", session_id: "s2", tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] },
  });
  hook({ hook_event_name: "PermissionRequest", request_id: "c1", session_id: "d2", nubo_agent: "copilot", tool_name: "Bash" });
  // No alert: the island stays on r1's approval card, not on the question's view.
  assert.deepEqual(asked, []);
  assert.equal(State.pendingApproval.requestId, "r1");
  assert.equal(task("agent_copilot").pillBadge, "approval");
  assert.deepEqual(sound.mock.calls.map((call) => call.arguments), [["approval"], ["work"], ["question"], ["approval"]]);
});

test("the next request in line comes up when the card is dropped, and keeps its own clock", () => {
  ask("r1");
  seconds(60);
  ask("r2", { session_id: "s2", tool_name: "Bash", tool_input: { command: "ls" } });
  emit("approval-expired", "r1");
  assert.equal(State.pendingApproval.requestId, "r2");
  assert.deepEqual(asked.at(-1), "alert:approval");
  // r1's 110 s run out: r2, which arrived 60 s later, is still on the card.
  seconds(50);
  assert.equal(State.pendingApproval?.requestId, "r2");
  seconds(60);
  assert.equal(State.pendingApproval, null);
});

test("a turn that ends takes its requests out of the line and releases them", () => {
  ask("r1");
  ask("r2", { session_id: "s2", tool_name: "Bash", tool_input: { command: "ls" } });
  ask("r3", { session_id: "s2", tool_name: "Bash", tool_input: { command: "pwd" } });
  hook({ hook_event_name: "Stop", session_id: "s2" });
  assert.deepEqual(State.approvalQueue, []);
  assert.deepEqual(sent("approval_decline"), [{ requestId: "r2", reason: "settled" }, { requestId: "r3", reason: "settled" }]);
  assert.equal(State.pendingApproval.requestId, "r1");
  // And when the card's own turn ends, nothing of it is left to come up.
  ask("r4", { tool_name: "Bash", tool_input: { command: "ls" } });
  hook({ hook_event_name: "Stop", session_id: "s1" });
  assert.equal(State.pendingApproval, null);
  assert.deepEqual(State.approvalQueue, []);
});

test("the same request arriving twice is acknowledged again, not declined", () => {
  ask("r1");
  ask("r1");
  assert.deepEqual(sent("approval_decline"), []);
  assert.deepEqual(sent("approval_ack"), [{ requestId: "r1" }, { requestId: "r1" }]);
});

test("an expired permission returns to the weekly recap instead of the timed overview", () => {
  State.mode = "expanded";
  State.view = "recap";
  ask("interrupt-recap");
  State.view = "approval";
  asked = [];
  seconds(110);
  // On screen, it says for a few seconds that it moved to the terminal.
  assert.equal(State.pendingApproval?.expired, true);
  assert.deepEqual(asked, []);
  seconds(8);
  assert.equal(State.pendingApproval, null);
  assert.deepEqual(asked, ["dropPin", "setView:recap"]);
});

test("a request that runs out of time says it is pending in the terminal, and its pill stays amber", () => {
  ask("r-late");
  const before = Notices.items.find((item) => item.key === "request/r-late");
  assert.equal(before.title, "Permission required");
  Notices.markRead(before.id);
  seconds(110);
  const after = Notices.items.find((item) => item.key === "request/r-late");
  assert.equal(after.title, "Pending in the terminal");
  assert.equal(after.target, "terminal");
  assert.equal(after.pill, CLAUDE);
  assert.equal(Notices.isUnread(after), true);
  assert.equal(task().state, "approval");
  // Answered in the terminal: the agent carries on, and so does its pill.
  hook({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: "C:\\Users\\me\\proj\\.env" } });
  assert.equal(task().state, "working");
});

test("the card that says it moved makes way at once for the next request", () => {
  State.mode = "expanded";
  ask("r-old");
  State.view = "approval";
  seconds(110);
  assert.equal(State.pendingApproval?.expired, true);
  ask("r-new");
  assert.notEqual(State.pendingApproval?.requestId, "r-old");
  assert.ok(State.pendingApproval?.requestId === "r-new" || State.approvalQueue.some((x) => x.requestId === "r-new"));
});

test("an unanswered card is withdrawn after 110 s", () => {
  ask("r1");
  State.view = "approval";
  asked = [];
  seconds(109);
  assert.notEqual(State.pendingApproval, null);
  seconds(1);
  assert.equal(State.pendingApproval, null);
  assert.equal(State.isPinned, false);
  // Claude Code asks in the terminal now: the pill stays amber until it carries on.
  assert.equal(task().state, "approval");
  assert.equal(task().pillBadge, null);
  assert.deepEqual(asked, ["dropPin", "setView:overview"]);
});

test("a card answered in time leaves nothing for the 110 s timer to undo", () => {
  ask("r1");
  // What the Allow button does to the state before the timer fires.
  State.pendingApproval = null;
  State.updateTask(CLAUDE, "working");
  asked = [];
  seconds(110);
  assert.deepEqual(asked, []);
  assert.equal(task().state, "working");
});

// ── What takes over from a stop ───────────────────────────────────────────────
// Stop arms a 10 s return to idle. A handler that writes a newer state cancels
// it; one that writes none leaves it alone, or the pill would stay finished.

/** A stop, then `event` one second later, then enough time for the timer. */
const afterStop = (event, extra = {}) => {
  hook({ hook_event_name: "Stop", ...extra });
  seconds(1);
  if (typeof event === "function") event();
  else hook({ ...event, ...extra });
  seconds(10);
};

test("a tool call within 10 s of a stop is not put back to idle", () => {
  afterStop({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(task().state, "working");
});

test("a tool result within 10 s of a stop is not put back to idle", () => {
  afterStop({ hook_event_name: "PostToolUse" });
  assert.equal(task().state, "working");
});

test("a failed tool call within 10 s of a stop keeps working, and its step", () => {
  afterStop({ hook_event_name: "PostToolUseFailure" });
  assert.equal(task().state, "working");
  assert.equal(task().steps.at(-1), "⚠ failed");
});

test("a permission request within 10 s of a stop keeps its card", () => {
  afterStop(() => ask("r1"));
  assert.equal(task().state, "approval");
  assert.equal(State.pendingApproval.requestId, "r1");
});

test("a permission request behind another pill keeps the front past the stop timer", () => {
  State.setFocus("integration_n8n");
  afterStop(() => ask("r1"));
  assert.equal(task().state, "approval");
  assert.equal(State.focusId, CLAUDE);
  assert.equal(State.pendingApproval.requestId, "r1");
});

test("a rate limit within 10 s of a stop stays a rate limit", () => {
  afterStop({ hook_event_name: "Notification", message: "Usage rate limit reached" });
  assert.equal(task().state, "ratelimit");
});

test("a question within 10 s of a stop stays a question", () => {
  afterStop({ hook_event_name: "Notification", message: "Shall I continue?" });
  assert.equal(task().state, "question");
});

test("a failed stop within 10 s of a stop stays an error, badge included", () => {
  afterStop({ hook_event_name: "StopFailure" });
  assert.equal(task().state, "error");
  State.setFocus("integration_n8n");
  afterStop({ hook_event_name: "StopFailure" });
  assert.equal(task().state, "error");
  assert.equal(task().pillBadge, "error");
});

test("a new turn behind another pill drops the finished badge straight away", () => {
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "Stop" });
  assert.equal(task().pillBadge, "finished");
  hook({ hook_event_name: "UserPromptSubmit", prompt: "next" });
  assert.equal(task().pillBadge, null);
});

test("an agent that goes back to work within 10 s of its stop keeps its pill", () => {
  afterStop(
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } },
    { nubo_agent: "gemini" },
  );
  assert.equal(task("agent_gemini").state, "working");
});

test("an agent's session ending takes its stop timer with it", () => {
  hook({ hook_event_name: "Stop", nubo_agent: "gemini" });
  hook({ hook_event_name: "SessionEnd", nubo_agent: "gemini" });
  hook({ hook_event_name: "SessionStart", nubo_agent: "gemini" });
  seconds(10);
  assert.notEqual(task("agent_gemini"), undefined);
});

test("a second stop restarts the 10 s: the first stop's timer no longer counts", () => {
  hook({ hook_event_name: "Stop" });
  seconds(3);
  hook({ hook_event_name: "Stop" });
  // 10 s after the first stop.
  seconds(7);
  assert.equal(task().state, "finished");
  // 9.9 s, then 10 s, after the second.
  seconds(2.9);
  assert.equal(task().state, "finished");
  seconds(0.1);
  assert.equal(task().state, "idle");
});

test("the end of a Claude Code session leaves no stop timer behind", () => {
  State.setFocus("integration_n8n");
  hook({ hook_event_name: "Stop", cwd: "/p/proj" });
  hook({ hook_event_name: "SessionEnd", cwd: "/p/proj" });
  assert.equal(task().state, "idle");
  assert.equal(task().pillBadge, null);
  // Whatever the pill shows next is not the stop's to undo. Set directly, the
  // way the Allow button does, because a hook event would cancel the timer itself.
  State.updateTask(CLAUDE, "working");
  State.setPillBadge(CLAUDE, "error");
  seconds(10);
  assert.equal(task().state, "working");
  assert.equal(task().pillBadge, "error");
});

test("one pill going back to work leaves another pill's stop timer running", () => {
  hook({ hook_event_name: "Stop", nubo_agent: "gemini" });
  afterStop({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(task().state, "working");
  assert.equal(task("agent_gemini"), undefined);
});

for (const [what, event] of [
  ["a session start", { hook_event_name: "SessionStart", cwd: "/p" }],
  ["a subagent starting", { hook_event_name: "SubagentStart" }],
  ["a subagent finishing", { hook_event_name: "SubagentStop" }],
  ["a notification that is neither a limit nor a question", { hook_event_name: "Notification", message: "Just so you know." }],
  ["an unknown event", { hook_event_name: "SomethingNew" }],
]) {
  test(`${what} within 10 s of a stop still lets the pill go idle`, () => {
    hook({ hook_event_name: "Stop" });
    seconds(1);
    hook(event);
    seconds(8.9);
    assert.equal(task().state, "finished");
    seconds(0.1);
    assert.equal(task().state, "idle");
  });
}

test("a declined permission request leaves the stop timer running", () => {
  // An agent's request is declined without a card.
  afterStop(
    { hook_event_name: "PermissionRequest", request_id: "r1", tool_name: "Bash" },
    { nubo_agent: "gemini" },
  );
  assert.equal(task("agent_gemini"), undefined);
  // So is a request from an agent that doesn't take approvals.
  ask("r1");
  afterStop(() => hook({ hook_event_name: "PermissionRequest", request_id: "r2", nubo_agent: "gemini", tool_name: "Bash" }));
  assert.deepEqual(sent("approval_decline"), [{ requestId: "r1", reason: "unsupported" }, { requestId: "r2", reason: "unsupported" }]);
  assert.equal(task().state, "idle");
});

for (const tool_name of ["ask_question", "default_api:ask_question"]) {
  test(`Antigravity ${tool_name} alerts and plays a sound until the question is answered`, (context) => {
    const sound = context.mock.method(Sound, "play", () => {});
    hook({
      hook_event_name: "PreToolUse",
      nubo_agent: "antigravity",
      tool_name,
      tool_input: { questions: [{ question: "Which deployment strategy should we use?" }] },
    });
    const active = task("agent_antigravity");
    assert.equal(active.state, "question");
    assert.equal(active.steps.at(-1), "Needs input · Which deployment strategy should we use?");
    assert.deepEqual(asked, ["alert:question"]);
    assert.equal(active.inputQuestion.message, "Which deployment strategy should we use?");
    const notice = Notices.items.find(item => item.view === "question");
    assert.equal(notice.detail, active.inputQuestion.message);
    assert.deepEqual(sound.mock.calls.map((call) => call.arguments), [["question"]]);
    assert.equal(State.pendingApproval, null, "the answer stays in Antigravity");
    assert.deepEqual(sent("approval_ack"), []);

    hook({ hook_event_name: "PostToolUse", nubo_agent: "antigravity", tool_name });
    assert.equal(active.state, "working");
    assert.equal(active.inputQuestion, undefined);
    assert.equal(Notices.items.find(item => item.id === notice.id).read, true);
    assert.equal(sound.mock.callCount(), 1);
  });
}

test("Antigravity namespaced questions use the selected interface language", () => {
  setLanguage("fr");
  try {
    hook({
      hook_event_name: "PreToolUse",
      nubo_agent: "antigravity",
      tool_name: "default_api:ask_question",
      tool_input: { questions: [{ question: "Quelle stratégie ?" }] },
    });
    assert.equal(task("agent_antigravity").steps.at(-1), "Réponse attendue · Quelle stratégie ?");
  } finally {
    setLanguage("en");
  }
});

test("Antigravity questions without usable text still alert with a translated label", () => {
  for (const questions of [undefined, [], [null], [{ question: 3 }], [{ question: "  " }]]) {
    hook({
      hook_event_name: "PreToolUse",
      nubo_agent: "antigravity",
      tool_name: "default_api:ask_question",
      tool_input: { questions },
    });
    assert.equal(task("agent_antigravity").state, "question");
    assert.equal(task("agent_antigravity").steps.at(-1), "Needs input");
  }
  assert.equal(asked.length, 5);
  assert.ok(asked.every((request) => request === "alert:question"));
});

test("two completions wait behind a task editor and keep their own messages after cleanup", async context => {
  State.mode = "expanded";
  State.view = "tasks";
  State.settings.alertsFromAllPills = true;
  const displayed = [];
  context.mock.method(island, "alert", view => {
    State.mode = "expanded";
    State.view = view;
    displayed.push([view, State.focusTask.finalLine, State.focusTask.finishedOrigin.sessionId]);
  });
  let first;
  context.mock.method(Bridge, "completionInForeground", async id =>
    id === "queue-one" ? new Promise(resolve => { first = resolve; }) : false);
  hook({ hook_event_name: "Stop", session_id: "queue-one", message: "First reply" });
  hook({ hook_event_name: "Stop", session_id: "queue-two", nubo_agent: "gemini", cwd: "C:/proj", message: "Second reply" });
  await new Promise(setImmediate);
  first(false);
  await new Promise(setImmediate);
  seconds(12);
  assert.deepEqual(displayed, []);
  assert.equal(State.view, "tasks");
  State.mode = "compact";
  State.notify();
  await new Promise(setImmediate);
  assert.deepEqual(displayed, [["finished", "First reply", "queue-one"]]);
  State.mode = "compact";
  State.notify();
  await new Promise(setImmediate);
  assert.deepEqual(displayed[1], ["finished", "Second reply", "queue-two"]);
});

test("a new agent completion waits until the active question is answered", async () => {
  State.settings.alertsFromAllPills = true;
  ask("active-question", {tool_name:"AskUserQuestion",tool_input:{questions:[
    {question:"Which?",options:[{label:"A"},{label:"B"}]}
  ]}});
  State.mode = "expanded";
  State.view = "question";
  asked = [];
  hook({hook_event_name:"Stop", session_id:"other-chat", nubo_agent:"gemini", cwd:"C:/proj", message:"Done elsewhere"});
  await new Promise(setImmediate);
  assert.equal(State.pendingApproval.requestId,"active-question");
  assert.deepEqual(asked,[]);
  State.endApproval();
  State.view = "overview";
  State.notify();
  await new Promise(setImmediate);
  assert.deepEqual(asked,["setView:finished"]);
});

test("a permission can expire behind a menu without interrupting it or resurfacing", async () => {
  State.mode = "expanded";
  State.view = "tasks";
  ask("queued-expiry");
  assert.equal(State.pendingApproval,null);
  assert.equal(State.approvalQueue.length,1);
  seconds(111);
  State.mode = "compact";
  State.notify();
  await new Promise(setImmediate);
  assert.deepEqual(asked,[]);
  assert.equal(State.approvalQueue.length,0);
});

test("a compact completion keeps its six seconds before the next one takes over", async context => {
  context.mock.method(Bridge, "completionInForeground", async () => true);
  const messages = [];
  context.mock.method(island, "showCompactCompletion", (_agent, text) => {
    messages.push(text);
    State.compactNotice = true;
    window.setTimeout(() => { State.compactNotice = false; State.notify(); }, 6000);
  });
  hook({hook_event_name:"Stop", session_id:"compact-one", message:"First"});
  hook({hook_event_name:"Stop", session_id:"compact-two", message:"Second"});
  await new Promise(setImmediate);
  seconds(5);
  assert.deepEqual(messages, ["First"]);
  seconds(1);
  await new Promise(setImmediate);
  assert.deepEqual(messages, ["First","Second"]);
  seconds(6);
});

test("a pending permission opens after leaving the task editor", async () => {
  State.mode = "expanded";
  State.view = "tasks";
  ask("queued-access");
  assert.deepEqual(asked, []);
  State.mode = "compact";
  State.notify();
  await new Promise(setImmediate);
  assert.equal(State.pendingApproval.requestId, "queued-access");
  assert.deepEqual(asked, ["alert:approval"]);
});
