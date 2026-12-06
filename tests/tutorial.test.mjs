import assert from "node:assert/strict";
import test from "node:test";
import { TutorialController } from "../src/island/tutorial.ts";

function fixture() {
  const events = [];
  const status = { view: "overview", mode: "expanded", paused: false, pendingApproval: null, isPinned: false };
  const guide = new TutorialController(() => status, () => {}, async () => events.push("saved"));
  const host = {
    alert: (view) => { status.view = view; events.push(view); },
    collapse: () => events.push("closed"),
    openTutorialDestination: (page) => events.push(page),
  };
  return { guide, host, status, events };
}

test("the tutorial rehearses the island and two isolated examples before opening a real task", () => {
  const { guide, host, events } = fixture();
  guide.request();
  assert.equal(guide.tryOpen(host), true);
  guide.tryClosing();
  assert.equal(guide.step, "island");
  guide.dockMoved();
  assert.equal(guide.step, "completion");
  guide.next();
  assert.equal(guide.step, "reminder");
  guide.next();
  assert.equal(guide.step, "choose");
  guide.exit("tasks");
  assert.equal(guide.step, null);
  assert.deepEqual(events, ["tutorial", "closed", "saved", "tasks"]);
  assert.equal(guide.tryOpen(host), false);
});

test("replay waits until a real approval and other active cards are clear", () => {
  const { guide, host, status, events } = fixture();
  guide.request();
  status.pendingApproval = { requestId: "live" };
  assert.equal(guide.tryOpen(host), false);
  status.pendingApproval = null;
  status.view = "recap";
  assert.equal(guide.tryOpen(host), false);
  status.view = "overview";
  assert.equal(guide.tryOpen(host), true);
  status.pendingApproval = { requestId: "another" };
  guide.next();
  guide.exit();
  assert.equal(guide.step, "island");
  assert.deepEqual(events, ["tutorial"]);
  status.pendingApproval = null;
  guide.exit();
  assert.deepEqual(events, ["tutorial", "saved", "closed"]);
  guide.request();
  assert.equal(guide.tryOpen(host), true);
  assert.equal(guide.step, "island");
});
