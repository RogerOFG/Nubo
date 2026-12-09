import { test } from "node:test";
import assert from "node:assert/strict";
import { answeredQuestionIds, isCodexQuestion, questionText } from "../src/core/agent-question.ts";

test("Codex synchronous and asynchronous questions keep the app's question text", () => {
  assert.ok(isCodexQuestion("request_user_input_async"));
  assert.ok(isCodexQuestion("request_user_input"));
  assert.equal(isCodexQuestion("exec_command"), false);
  assert.equal(questionText({ questions: [{ title: "Keep it?", options: ["Yes", "No"] }, { question: "Which project?" }] }), "Keep it?\n\nWhich project?");
  assert.equal(questionText({ questions: [{ title: "<script>text only</script>" }] }), "<script>text only</script>");
  assert.equal(questionText({ questions: [null, {}, 42] }), "");
});

test("only an explicit native question reply resolves its matching call", () => {
  const reply = JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "q1", 0]), answer: "Keep it" }]);
  assert.deepEqual(answeredQuestionIds(`<send_user_message_question_reply>${reply}</send_user_message_question_reply>`), ["q1"]);
  assert.deepEqual(answeredQuestionIds("Some unrelated user message mentioning q1"), []);
  assert.deepEqual(answeredQuestionIds("<send_user_message_question_reply>invalid</send_user_message_question_reply>"), []);
});
