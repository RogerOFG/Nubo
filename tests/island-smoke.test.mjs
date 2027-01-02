// The island as main.ts builds it: it loads, opens, changes view and folds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { answers, installWebview, sentCalls, settle } from "./webview.mjs";

installWebview();
const root = document.createElement("div");
document.body.append(root);
const { Island } = await import("../src/island/island.ts");
const { State } = await import("../src/core/state.ts");
const { RESUME_CHOICE } = await import("../src/core/session-target.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");

test("agent notices nobody saw are counted on the folded island, and open the unread list", async () => {
  const { Notices } = await import("../src/core/notifications.ts");
  const island = new Island(root);
  island.applySettings();
  // What a frame does for the badge (the test's window draws no frames).
  const drawn = async () => {
    await settle();
    island.syncUnreadBadge();
  };
  await drawn();
  const badge = [...root.querySelectorAll("button")].find((b) => b.id === "unread-badge");
  for (const item of [...Notices.items]) Notices.remove(item.id);
  island.setView("overview");
  island.collapse();
  await drawn();
  assert.equal(State.mode, "compact");
  assert.equal(badge.hidden, true, "nothing unseen");
  // A finished card that folds by itself, untouched: counted as unseen.
  const done = Notices.add({ key: "stop/1", kind: "agents", source: "proj", title: "Session finished", detail: "done",
    important: false, pill: "integration_claude", view: "finished" });
  island.alert("finished");
  await drawn();
  assert.equal(State.mode, "expanded");
  assert.equal(badge.hidden, true, "not while the island is open");
  island.fsm.forcePetit();
  await drawn();
  assert.equal(State.mode, "compact");
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "1");
  Notices.add({ key: "reminder/x", kind: "reminders", source: "Nubo", title: "Tea", detail: "", important: false });
  await drawn();
  assert.equal(badge.textContent, "1", "only the agents' notices");
  // Closed all the way (Nubo in it): still counted.
  island.fsm.forceHidden();
  await drawn();
  assert.equal(State.mode, "hidden");
  assert.equal(badge.hidden, false);
  island.fsm.forcePetit();
  await drawn();
  badge.fire("click");
  await drawn();
  assert.equal(State.mode, "expanded");
  assert.equal(State.view, "notifications");
  assert.equal(State.settings.notificationFilter, "agents");
  assert.equal(State.settings.notificationUnread, true);
  Notices.markRead(done.id);
  island.setView("overview");
  island.collapse();
  await drawn();
  assert.equal(badge.hidden, true);
  // Leave the shared state as the next test expects it.
  State.settings = { ...State.settings, notificationFilter: "all", notificationUnread: false };
  island.fsm.forceHidden();
  await settle();
});

test("the island builds, opens on each everyday view and folds", async () => {
  const island = new Island(root);
  island.applySettings();
  await settle();
  assert.ok(root.children.length > 0);
  assert.equal(State.mode, "hidden");

  for (const view of ["overview", "prompt", "tasks", "notifications", "wardrobe", "settings"]) {
    island.setView(view);
    await settle();
    assert.equal(State.mode, "expanded", view);
    assert.equal(State.view, view);
  }
  island.setView("overview");
  island.collapse();
  await settle();
  assert.equal(State.mode, "compact");
});

test("the first fold of a waiting card says, once, which keys bring it back", async () => {
  const island = new Island(root);
  island.applySettings();
  await settle();
  localStorage.removeItem("nubo.foldHintSeen.v1");
  const chips = () => [...root.querySelectorAll(".compact-completion")];
  State.settings.shortcuts = {};
  State.pendingApproval = { requestId: "fold-1", sessionId: "s", pillId: "integration_claude", tool: "Bash", command: "Bash · ls" };
  island.setView("approval");
  await settle();
  island.foldApproval();
  await settle();
  assert.equal(State.mode, "compact");
  const [tip] = chips().filter((chip) => chip.textContent === "Ctrl+Alt+A brings the card back");
  assert.ok(tip, chips().map((chip) => chip.textContent).join(" | "));
  island.setView("approval");
  await settle();
  island.foldApproval();
  await settle();
  assert.deepEqual(chips().filter((chip) => chip !== tip).map((chip) => chip.textContent), [], "no second tip");
  State.pendingApproval = null;
  State.isPinned = false;
  island.fsm.pinned = false;
  island.setView("overview");
  island.collapse();
  await settle();
});

test("a session whose terminal is gone is offered to resume, and a live one only its windows", async () => {
  setLanguage("en");
  const island = new Island(root);
  island.applySettings();
  await settle();
  const id = "0f3c2a1b-9d8e-4c7b-a6f5-1e2d3c4b5a69";
  const claude = State.upsertWorkspacePill("integration_claude", "proj", "C:\\work\\proj");
  claude.sessionId = id;
  State.setFocus("integration_claude");
  island.setView("overview");
  const sent = (cmd) => sentCalls.filter(([name]) => name === cmd).map(([, args]) => args);
  const wait = async () => { for (let i = 0; i < 8; i++) await settle(); };

  // Ended: only the way out, and it resumes with the session and its folder.
  answers.set("open_session", false);
  answers.set("session_window_choices", []);
  answers.set("session_alive", false);
  answers.set("resume_session", true);
  island.openTerminal();
  await wait();
  assert.equal(State.view, "note");
  assert.deepEqual(State.sessionWindowPicker.choices, [{ id: RESUME_CHOICE, label: "Resume in a new terminal" }]);
  assert.equal(State.noteMessage, "This session's terminal is closed. Resume it in a new terminal?");
  assert.ok(sent("log_line").some((a) => a.message === "agents.resume_offered ok alive=false windows=0"));
  await State.sessionWindowPicker.choose(RESUME_CHOICE);
  assert.deepEqual(sent("resume_session"), [{ sessionId: id, folder: "C:\\work\\proj" }]);
  assert.equal(State.sessionWindowPicker, null);
  assert.equal(State.view, "overview");

  // Alive: its windows (here, none) and never a second copy of the session.
  island.setView("overview");
  answers.set("session_alive", true);
  island.openTerminal();
  await wait();
  assert.equal(State.sessionWindowPicker, null);
  assert.equal(State.noteMessage, "Couldn't locate the source window. Open the agent's app or terminal to respond.");
  assert.equal(sent("resume_session").length, 1);

  // Unknown (Linux): the windows and the way out.
  island.setView("overview");
  answers.set("session_alive", null);
  answers.set("session_window_choices", [{ id: "1:2", label: "Terminal · proj" }]);
  island.openTerminal();
  await wait();
  assert.deepEqual(State.sessionWindowPicker.choices.map((c) => c.id), ["1:2", RESUME_CHOICE]);
  await State.sessionWindowPicker.choose(null);

  for (const k of ["open_session", "session_window_choices", "session_alive", "resume_session"]) answers.delete(k);
});
