// The notification centre with a long history: what is drawn again, what is
// left alone, and when it is written.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { installWebview, settle } from "./webview.mjs";

const { win } = installWebview();
let writes = 0;
const keep = localStorage.setItem;
localStorage.setItem = (k, v) => { if (k === "nubo.notifications.v1") writes++; keep(k, v); };
const { Notices } = await import("../src/core/notifications.ts");
const { buildNotifications } = await import("../src/views/notifications.ts");
const { State } = await import("../src/core/state.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");
const notice = (key, extra = {}) => ({ key, kind: "agents", source: "Codex", title: key, detail: `about ${key}`, important: false, ...extra });
const stored = () => JSON.parse(localStorage.getItem("nubo.notifications.v1"));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let view;
const rows = () => view.el.find(".notice-row");
const list = () => view.el.find(".notice-list")[0];
beforeEach(async () => {
  for (const item of [...Notices.items]) Notices.remove(item.id);
  State.settings = { ...State.settings, notificationFilter: "all", notificationUnread: false };
  view = buildNotifications({});
  document.body.replaceChildren(view.el);
  view.sync();
  await wait(650); // the last burst is over
  writes = 0;
});

test("a new notice leaves the other rows, the focus and the scroll as they were", () => {
  for (let i = 0; i < 6; i++) Notices.add(notice(`n${i}`, { source: i % 2 ? "Codex" : "Claude" }));
  view.sync();
  const before = rows();
  const faces = view.el.find("canvas");
  before[3].find("button")[0].focus();
  list().scrollTop = 120;
  Notices.add(notice("fresh", { source: "Gemini" }));
  view.sync();
  assert.equal(rows().length, 7);
  assert.ok(rows().slice(1).every((row, i) => row === before[i]));
  assert.ok(faces.every((c) => view.el.find("canvas").includes(c)), "the portraits are not drawn again");
  assert.equal(document.activeElement, before[3].find("button")[0]);
  assert.equal(list().scrollTop, 120);
});

test("a changed notice is updated in its own row, and deleting moves the focus on", () => {
  for (const key of ["a", "b", "c"]) Notices.add(notice(key));
  view.sync();
  const [first, second] = rows();
  first.find("button")[0].fire("click");
  assert.ok(rows()[0] === first);
  assert.equal(first.find("button")[0].getAttribute("aria-expanded"), "true");
  first.find("button").at(-1).fire("click");
  assert.ok(rows()[0] === second);
  assert.ok(document.activeElement === second.find("button")[0]);
});

test("a long history is drawn a page at a time", () => {
  for (let i = 0; i < 130; i++) Notices.add(notice(`n${i}`));
  view.sync();
  assert.equal(rows().length, 40);
  const first = rows()[0];
  list().scrollHeight = 1000;
  list().scrollTop = 900;
  list().fire("scroll");
  assert.equal(rows().length, 80);
  assert.ok(rows()[0] === first);
});

test("the filters follow the language without being rebuilt", () => {
  const filters = view.el.find(".notice-filter");
  setLanguage("es");
  try {
    view.sync();
    assert.ok(view.el.find(".notice-filter").every((f, i) => f === filters[i]));
    assert.notEqual(filters[0].textContent, "All");
  } finally {
    setLanguage("en");
  }
});

test("one notice is written at once, a burst together, and showing one writes nothing", async () => {
  Notices.add(notice("alone"));
  assert.equal(writes, 1);
  for (let i = 0; i < 50; i++) Notices.add(notice(`burst${i}`));
  assert.equal(writes, 1);
  await wait(400);
  assert.equal(writes, 2);
  assert.equal(stored().length, 51);
  await wait(400);
  Notices.present("overview", null);
  Notices.finishPresentation();
  await settle();
  assert.equal(writes, 2);
});

for (const event of ["pagehide", "visibilitychange"]) {
  test(`nothing waiting is lost on ${event}`, () => {
    Notices.add(notice("one"));
    Notices.add(notice("two"));
    assert.equal(stored().length, 1);
    win.fire(event);
    assert.equal(stored().length, 2);
  });
}
