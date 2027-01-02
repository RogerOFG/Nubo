import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";

installFakeDom();
const storage = new Map();
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
const { Notices } = await import("../src/core/notifications.ts");
const { buildNotifications } = await import("../src/views/notifications.ts");
const { groupNotices } = await import("../src/views/notifications.ts");
const { State } = await import("../src/core/state.ts");
const { Bridge } = await import("../src/core/bridge.ts");
const notice = (key, extra = {}) => ({ key, kind: "agents", source: "Codex", title: key, detail: "<script>untrusted</script>", important: false, ...extra });
const reset = () => { for (const item of [...Notices.items]) Notices.remove(item.id); State.settings={...State.settings,notificationFilter:"all",notificationUnread:false}; };
const click = el => { for (const fn of el.listeners.get("click") ?? []) fn({}); };

test("category and unread filters save together and restore after a settings reload",context=>{
  reset();let saved;
  context.mock.method(Bridge,'saveSettings',async settings=>{saved=JSON.stringify(settings)});
  Notices.add(notice('agent-filter'));Notices.add(notice('reminder-filter',{kind:'reminders'}));
  const view=buildNotifications({});view.sync();
  const button=(host,name)=>host.el.find('.notice-filter').find(x=>x.textContent===name);
  click(button(view,'Reminders'));click(button(view,'Unread'));
  const restored=JSON.parse(saved);assert.equal(restored.notificationFilter,'reminders');assert.equal(restored.notificationUnread,true);
  State.settings={...State.settings,notificationFilter:'all',notificationUnread:false};
  const reopened=buildNotifications({});reopened.sync();
  // Settings arrive after views are constructed during the real boot.
  State.settings=restored;reopened.sync();
  assert.equal(button(reopened,'Reminders').getAttribute('aria-pressed'),'true');
  assert.equal(button(reopened,'Unread').getAttribute('aria-pressed'),'true');
  assert.equal(reopened.el.find('.notice-row').length,1);
  click(button(reopened,'All'));click(button(reopened,'Unread'));
  assert.equal(JSON.parse(saved).notificationFilter,'all');assert.equal(JSON.parse(saved).notificationUnread,false);
});

test("notification category cards never inherit the canvas avatar class",()=>{
  reset();
  const kinds=['agents','reminders','updates','integrations','nubo'];
  for(const kind of kinds)Notices.add(notice(`category-${kind}`,{kind,source:'Nubo',title:`Title ${kind}`,detail:`Detail ${kind}`}));
  const view=buildNotifications({});view.sync();
  assert.equal(view.el.find('.notice-group').length,5);
  for(const canvas of view.el.find('canvas'))for(const kind of kinds)assert.equal(canvas.classList.contains(`notice-${kind}`),false,`${kind} collides with the avatar sizing rules`);
  assert.equal(view.el.find('.notice-row').length,5);
  assert.match(view.el.textContent,/Title nubo/);assert.match(view.el.textContent,/Detail nubo/);
});

test("history persists, deduplicates and retains the newest 200 entries in time order", () => {
  reset();
  const now = Date.now();
  Notices.add(notice("newest"), now);
  Notices.add(notice("older"), now - 1000);
  Notices.add(notice("newest"), now + 1);
  assert.deepEqual(Notices.items.map(x => x.key), ["newest", "older"]);
  Notices.add(notice("expired"), now - 31 * 86400000);
  assert.equal(Notices.items.length, 2);
  for (let i = 0; i < 205; i++) Notices.add(notice(`n${i}`), now + i + 10);
  assert.equal(Notices.items.length, 200);
  assert.equal(Notices.items[0].key, "n204");
  Notices.flush(); // a burst is written together, a moment later
  const saved = JSON.parse(storage.get("nubo.notifications.v1"));
  assert.equal(saved.length, 200);
  Notices.markRead(saved[0].id);
  assert.equal(Notices.unread, 199);
  Notices.clearRead();
  assert.equal(Notices.items.length, 199);
  assert.equal(Notices.items.some(x => x.id === saved[0].id), false);
});

test("filters combine category and unread; history text is never parsed as HTML", () => {
  reset();
  Notices.add(notice("agent", { important: true }));
  Notices.add(notice("reminder", { kind: "reminders" }));
  const view = buildNotifications({});
  view.sync();
  assert.equal(view.el.find(".notice-row").length, 2);
  const filter = prefix => view.el.find(".notice-filter").find(x => x.textContent.startsWith(prefix));
  click(filter("Agents"));
  assert.equal(filter("Agents").getAttribute("aria-pressed"), "true");
  assert.equal(view.el.find(".notice-row").length, 1);
  click(filter("Unread"));
  click(view.el.find(".notice-summary")[0]);
  assert.equal(Notices.unread, 1);
  assert.equal(view.el.find(".notice-row").length, 0);
});

test("visible alerts become unread only when missed, and responding keeps them read", () => {
  reset();
  Notices.add(notice("finish", { pill: "agent_codex" }));
  Notices.present("finished", "agent_codex");
  assert.equal(Notices.unread, 0);
  Notices.acknowledge("finished", "agent_codex");
  Notices.finishPresentation();
  assert.equal(Notices.unread, 0);
  assert.equal(Notices.items[0].read, true);
  Notices.add(notice("missed", { pill: "agent_codex" }));
  Notices.present("finished", "agent_codex");
  assert.equal(Notices.unread, 0);
  Notices.finishPresentation();
  assert.equal(Notices.unread, 1);
  Notices.add(notice("request", { target: "approval", request: "r1" }));
  Notices.present("approval", "agent_codex", "r1");
  Notices.acknowledgeRequest("r1");
  Notices.finishPresentation();
  assert.equal(Notices.items.find(x => x.key === "request").read, true);
});

test("only consecutive notices of the same source and day share a Nubo", () => {
  const now = Date.now();
  const sample = (pill, at = now) => ({ ...notice(pill), pill, at });
  const groups = groupNotices([sample("agent_codex"), sample("agent_codex"), sample("integration_claude"),
    sample("agent_codex"), sample("agent_codex", now - 86400000)]);
  assert.deepEqual(groups.map(x => x.length), [2, 1, 1, 1]);
});

test("accepting an integration card acknowledges its exact displayed notice", () => {
  reset();
  const original = Notices.add(notice("integration/one", { kind: "integrations", pill: "integration_github", view: "overview" }));
  Notices.present("overview", "integration_github", undefined, original.id);
  const newer = Notices.add(notice("integration/two", { kind: "integrations", pill: "integration_github", view: "overview" }));
  Notices.acknowledge("overview", "integration_github");
  Notices.finishPresentation();
  assert.equal(Notices.items.find(x => x.id === original.id).read, true);
  assert.equal(Notices.items.find(x => x.id === newer.id).read, false);
  assert.equal(Notices.items.length, 2, "accepted notices remain in All");
});

test("a later reply enriches the same record without losing its read state or timestamp", () => {
  reset();
  const original = Notices.add(notice("same-turn", { detail: "Session finished", pill: "agent_antigravity", view: "finished" }));
  Notices.present("finished", "agent_antigravity", undefined, original.id);
  Notices.acknowledge("finished", "agent_antigravity");
  Notices.add(notice("same-turn", { detail: "The actual final reply", pill: "agent_antigravity", view: "finished" }), original.at + 12000);
  assert.equal(Notices.items.length, 1);
  assert.equal(Notices.items[0].id, original.id);
  assert.equal(Notices.items[0].at, original.at);
  assert.equal(Notices.items[0].detail, "The actual final reply");
  assert.equal(Notices.unread, 0);
  Notices.add(notice("same-turn", { detail: "", pill: "agent_antigravity", view: "finished" }));
  assert.equal(Notices.items[0].detail, "The actual final reply");
});

test("a finished card does not acknowledge a later error from the same agent", () => {
  reset();
  const finish = Notices.add(notice("finished-event", { pill: "agent_antigravity", view: "finished" }));
  const failure = Notices.add(notice("failed-event", { pill: "agent_antigravity", view: "error" }));
  Notices.present("finished", "agent_antigravity");
  Notices.acknowledge("finished", "agent_antigravity");
  assert.equal(Notices.items.find(x => x.id === finish.id).read, true);
  assert.equal(Notices.items.find(x => x.id === failure.id).read, false);
});

test("opening an origin asynchronously only marks the captured notice after navigation succeeds", () => {
  reset();
  const first = Notices.add(notice("first-question", { pill: "agent_codex", view: "question" }));
  Notices.present("question", "agent_codex", undefined, first.id);
  const id = Notices.currentId("question", "agent_codex");
  assert.equal(id, first.id);
  // A failed navigation never calls markRead.
  assert.equal(Notices.items.find(item => item.id === first.id).read, false);
  const second = Notices.add(notice("second-question", { pill: "agent_codex", view: "question" }));
  Notices.present("question", "agent_codex", undefined, second.id);
  Notices.markRead(id);
  assert.equal(Notices.items.find(item => item.id === first.id).read, true);
  assert.equal(Notices.items.find(item => item.id === second.id).read, false);
});

test("reminders show their task, schedule and clock even after being read", () => {
  reset();
  const item = Notices.add(notice("reminder/task/today", {kind:"reminders",source:"Nubo",title:"Restart Claude",
    detail:"Reminder · 19:00 · Once",target:"tasks"}));
  const view = buildNotifications({setPinned(){}});
  view.sync();
  assert.match(view.el.textContent, /Restart Claude/);
  assert.match(view.el.textContent, /19:00/);
  assert.match(view.el.textContent, /Time's up/);
  assert.equal(view.el.find(".notice-clock").length, 1);
  Notices.markRead(item.id); view.sync();
  assert.equal(view.el.find(".notice-row")[0].classList.contains("unread"), false);
  assert.equal(view.el.find(".notice-clock").length, 1);
});

test("pinning is optional and the panel has no search or star filter", () => {
  State.isPinned = false;
  const view = buildNotifications({ setPinned: on => { State.isPinned = on; } });
  view.sync();
  let pin = view.el.find(".notice-pin")[0];
  assert.equal(pin.getAttribute("aria-pressed"), "false");
  click(pin);
  assert.equal(State.isPinned, true);
  assert.equal(pin.getAttribute("aria-pressed"), "true");
  click(pin);
  assert.equal(State.isPinned, false);
  assert.equal(view.el.find("input").length, 0);
  assert.equal(view.el.find(".notice-filter").some(x => x.textContent === "Important"), false);
});

test("the agents' unseen notices are counted apart, and one on screen is not unseen", () => {
  reset();
  const a = Notices.add(notice("agent-1", { kind: "agents", pill: "integration_claude", view: "finished" }));
  Notices.add(notice("agent-2", { kind: "agents" }));
  Notices.add(notice("reminder", { kind: "reminders" }));
  assert.equal(Notices.unreadAgents, 2);
  Notices.present("finished", "integration_claude", undefined, a.id);
  assert.equal(Notices.unreadAgents, 1, "on screen, being looked at");
  // Folded away unanswered (the island leaves home): unseen again.
  Notices.finishPresentation();
  assert.equal(Notices.unreadAgents, 2);
  Notices.markRead(a.id);
  assert.equal(Notices.unreadAgents, 1);
});

test("a historical permission can only open its matching live request and never approve it", () => {
  reset();
  Notices.add(notice("permission", { target: "approval", request: "old", important: true }));
  const views = [];
  const view = buildNotifications({ setView: v => views.push(v) });
  State.pendingApproval = null;
  view.sync();
  click(view.el.find(".notice-summary")[0]);
  assert.equal(view.el.find("button").some(x => x.textContent === "Open"), false);
  assert.match(view.el.textContent, /<script>untrusted<\/script>/);
  State.pendingApproval = { requestId: "different" };
  view.sync();
  assert.equal(view.el.find("button").some(x => x.textContent === "Open"), false);
  State.pendingApproval = { requestId: "old" };
  view.sync();
  click(view.el.find("button").find(x => x.textContent === "Open"));
  assert.deepEqual(views, ["approval"]);
  State.pendingApproval = null;
});

test("a request that moved to the terminal opens that terminal, while its pill is there", () => {
  reset();
  Notices.add(notice("moved", { target: "terminal", pill: "integration_claude", important: true }));
  const did = [];
  const view = buildNotifications({ setView: v => did.push(`view:${v}`), setFocus: id => did.push(`focus:${id}`), openTerminal: () => did.push("terminal") });
  const keepTasks = State.tasks;
  State.tasks = [];
  view.sync();
  click(view.el.find(".notice-summary")[0]);
  assert.equal(view.el.find("button").some(x => x.textContent === "Open"), false);
  State.tasks = [{ id: "integration_claude", name: "proj", color: "#ffffff", state: "approval", steps: [], stepIndex: 0 }];
  view.sync();
  click(view.el.find("button").find(x => x.textContent === "Open"));
  assert.deepEqual(did, ["focus:integration_claude", "terminal"]);
  State.tasks = keepTasks;
});

test("reopening restores read state, removes expired or invalid entries and handles damaged storage", async () => {
  reset();
  Notices.add(notice("persisted"));
  Notices.markRead();
  Notices.flush();
  const saved = JSON.parse(storage.get("nubo.notifications.v1"));
  storage.set("nubo.notifications.v1", JSON.stringify([
    { ...saved[0], id: "expired", at: Date.now() - 31 * 86400000 },
    { ...saved[0], id: "bad", target: "shell" },
    ...saved,
  ]));
  const reopen = async key => (await import(new URL(`../src/core/notifications.ts?${key}`, import.meta.url).href)).Notices;
  const restored = await reopen("restore");
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].key, "persisted");
  assert.equal(restored.unread, 0);
  storage.set("nubo.notifications.v1", "damaged");
  assert.equal((await reopen("damaged")).items.length, 0);
});
