// The permission card's clock: the last 30 s counted on the card, and what it
// says once the terminal has taken over (core/approval-clock.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { State } = await import("../src/core/state.ts");
const { buildApproval } = await import("../src/views/views.ts");
const { emit } = await import("./tauri.mjs");
const { registerHookHandlers } = await import("../src/island/hooks.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");

registerHookHandlers({ alert() {}, setView() {}, reveal() {}, dropPin() {} });

/** The card for a Bash request, as the relay sends it. */
function card(command) {
  setLanguage("en");
  State.tasks = [];
  State.pendingApproval = null;
  State.approvalQueue = [];
  emit("hook", { hook_event_name: "PermissionRequest", request_id: `r${Math.random()}`, session_id: "s", cwd: "C:/p",
    tool_name: "Bash", tool_input: { command } });
  const view = buildApproval({ decide() {}, answerInTerminal() {}, foldApproval() {} });
  view.sync();
  return { view };
}

test("the last 30 s are counted on the card, down to the terminal taking over", async (t) => {
  const { approvalTimeLeft, formatTimeLeft, nextCountdownTick } = await import("../src/core/approval-clock.ts");
  assert.equal(approvalTimeLeft(undefined, 0), null);
  assert.equal(approvalTimeLeft(0, 77_000), null);
  assert.equal(approvalTimeLeft(0, 78_000), 30_000);
  assert.equal(approvalTimeLeft(0, 120_000), 0);
  assert.equal(formatTimeLeft(25_400), "0:26");
  assert.equal(formatTimeLeft(30_000), "0:30");
  assert.equal(formatTimeLeft(0), "0:00");
  assert.equal(nextCountdownTick(0, 10_000), 68_000, "wakes when the countdown starts");
  assert.equal(nextCountdownTick(0, 80_250), 750, "then each second");
  assert.equal(nextCountdownTick(0, 108_000), null);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const now = Math.ceil(performance.now()); // whole, so that the sums are exact
  t.mock.method(performance, "now", () => now);
  const { view } = card("npm test");
  const left = () => view.el.querySelector("time-left");
  assert.equal(left().hidden, true, "nothing to count yet");
  State.pendingApproval = { ...State.pendingApproval, arrivedAt: now - 85_000 };
  view.sync();
  assert.equal(left().hidden, false);
  assert.equal(left().textContent, "0:23 left");
  setLanguage("es");
  view.sync();
  assert.equal(left().textContent, "quedan 0:23");
  setLanguage("en");
});

test("a card whose time ran out says it moved to the terminal, and opens it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setLanguage("en");
  State.pendingApproval = { requestId: "x1", sessionId: "s", pillId: "integration_claude", tool: "Bash", command: "Bash · ls",
    arrivedAt: 0, expired: true };
  const did = [];
  const view = buildApproval({ decide: (d) => did.push(d), answerInTerminal: () => did.push("decline"), foldApproval() {},
    openTerminal: () => did.push("open"), leaveExpired: () => did.push("leave") });
  view.sync();
  const labels = view.el.find("button").map((b) => b.textContent).filter(Boolean);
  assert.equal(labels.some((l) => l.startsWith("Allow") || l.startsWith("Deny")), false);
  assert.match(view.el.textContent, /is waiting in the terminal/);
  assert.match(view.el.textContent, /Moved to the terminal\./);
  assert.equal(view.el.querySelector("time-left"), null);
  view.el.find("button").find((b) => b.textContent === "Open terminal").fire("click");
  assert.deepEqual(did, ["open", "leave"]);
  State.pendingApproval = null;
});
