import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionTarget } from "../src/core/session-target.ts";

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
