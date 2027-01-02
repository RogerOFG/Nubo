import { test } from "node:test";
import assert from "node:assert/strict";
import { ProjectWindows, sessionTarget,openSingleSessionChoice, canResume, fallbackChoices } from "../src/core/session-target.ts";

test("one valid host opens directly; multiple hosts never choose a window automatically",async()=>{
 const opened=[];const open=async id=>{opened.push(id);return true};
 assert.equal(await openSingleSessionChoice([{id:'warp'}],open),true);assert.deepEqual(opened,['warp']);
 opened.length=0;
 assert.equal(await openSingleSessionChoice([{id:'warp'},{id:'terminal'}],open),null);
 assert.equal(await openSingleSessionChoice([],open),null);assert.deepEqual(opened,[]);
});
test("a sole window that closes or fails to open is not treated as success",async()=>{
 const choices=[{id:'closed'}];
 assert.equal(await openSingleSessionChoice(choices,async()=>false),false);
 assert.equal(await openSingleSessionChoice(choices,async()=>null),false);
 assert.equal(await openSingleSessionChoice(choices,async()=>{throw Error('closed')}),false);
});

test("a completion opens its original session after another session updates the pill", () => {
  const task = { id: "integration_claude", sessionId: "new", sessionCwd: "C:/new", name: "New project",
    finishedOrigin: { sessionId: "old", path: "C:/old", projectName: "Original project" } };
  assert.deepEqual(sessionTarget(task, "finished", null), task.finishedOrigin);
  assert.deepEqual(sessionTarget(task, "overview", null),
    { sessionId: "new", path: "C:/new", projectName: "New project" });
});

test("a permission opens its request's session without borrowing another project's path", () => {
  const task = { id: "integration_claude", sessionId: "new", sessionCwd: "C:/new", name: "New project" };
  const pending = { pillId: task.id, sessionId: "waiting" };
  assert.deepEqual(sessionTarget(task, "approval", pending), { sessionId: "waiting", path: null, projectName: null });
  assert.deepEqual(sessionTarget(task, "question", pending), { sessionId: "waiting", path: null, projectName: null });
  assert.equal(sessionTarget(task, "approval", { ...pending, pillId: "agent_other" }).sessionId, "new");
});

test("absent session metadata never fabricates a terminal target", () => {
  assert.deepEqual(sessionTarget(undefined, "finished", null), { sessionId: null, path: null, projectName: null });
});

test("a Codex question opens its source chat after another chat updates the pill", () => {
  const task = { id: "agent_codex", name: "Codex", sessionId: "new-chat", sessionCwd: "C:/new",
    inputQuestion: { id: "q", message: "Which one?", sessionId: "question-chat", acknowledged: false } };
  assert.deepEqual(sessionTarget(task, "question", null), { sessionId: "question-chat", path: null, projectName: null });
});

test("an explicit choice follows the same agent and project across sessions only while live", () => {
  const memory = new ProjectWindows();
  const hosts = [{id:"20:42"}, {id:"10:31"}];
  memory.observe("claude","first","C:/work/DIEPO");
  memory.remember(memory.key("claude","first"), "10:31");
  memory.observe("claude","second","c:\\work\\diepo\\");
  const key = memory.key("claude","second");
  assert.deepEqual(memory.candidates(key, hosts), [hosts[1]]);
  for (const [agent, path] of [["claude","D:/other/DIEPO"],["amp","C:/work/DIEPO"],["claude",""]]) {
    memory.observe(agent,"third"+path,path);
    assert.deepEqual(memory.candidates(memory.key(agent,"third"+path),hosts),hosts);
  }
  const changed = [hosts[0],{id:"10:32"}];
  assert.deepEqual(memory.candidates(key,changed),changed);
  assert.deepEqual(memory.candidates(key,hosts),hosts);
});

test("a window picked for one project is only the first offer for another project of the same agent", async () => {
  const memory = new ProjectWindows();
  const hosts = [{id:"1:10"}, {id:"2:20"}];
  memory.observe("claude","sA","C:/p/A");
  memory.observe("claude","sB","C:/p/B");
  memory.remember(memory.key("claude","sA"), "2:20");
  memory.rememberAgent("claude", "2:20");
  const offer = memory.agentFirst("claude", memory.candidates(memory.key("claude","sB"), hosts));
  assert.deepEqual(offer, [hosts[1], hosts[0]]);
  const opened = [];
  assert.equal(await openSingleSessionChoice(offer, async id => { opened.push(id); return true; }), null);
  assert.deepEqual(opened, []);
  // The project it was picked for still opens straight away.
  assert.deepEqual(memory.agentFirst("claude", memory.candidates(memory.key("claude","sA"), hosts)), [hosts[1]]);
  // A window that closed is forgotten.
  assert.deepEqual(memory.agentFirst("claude", [hosts[0]]), [hosts[0]]);
  assert.deepEqual(memory.agentFirst("claude", hosts), hosts);
});

test("only a Claude Code session with its ID and folder can be resumed", () => {
  const id = "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69";
  assert.equal(canResume("integration_claude", { sessionId: id, path: "C:\\work\\proj" }), true);
  assert.equal(canResume("agent_cursor", { sessionId: id, path: "/home/me/proj" }), true);
  assert.equal(canResume("agent_codex", { sessionId: id, path: "C:/p" }), false, "another agent's session");
  assert.equal(canResume("integration_claude", { sessionId: null, path: "C:/p" }), false);
  assert.equal(canResume("integration_claude", { sessionId: id, path: null }), false);
  assert.equal(canResume("integration_claude", { sessionId: id, path: "relative/p" }), false);
  for (const bad of ["--dangerously-skip-permissions", `${id} --x`, `${id};calc`, "abc"]) {
    assert.equal(canResume("integration_claude", { sessionId: bad, path: "C:/p" }), false, bad);
  }
  assert.equal(canResume(undefined, { sessionId: id, path: "C:/p" }), false);
});

test("a live session gets its windows, an ended one only the way out, an unknown one both", () => {
  const windows = [{ id: "1:2" }];
  assert.deepEqual(fallbackChoices(windows, true, true), { windows, resume: false });
  assert.deepEqual(fallbackChoices(windows, false, true), { windows: [], resume: true });
  assert.deepEqual(fallbackChoices(windows, null, true), { windows, resume: true });
  assert.deepEqual(fallbackChoices(windows, false, false), { windows, resume: false });
});
