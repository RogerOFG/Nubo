// What is being written in a task or a note outlives the tab, never replaces a
// newer entry, and a save that fails says so.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { installWebview, settle } from "./webview.mjs";

installWebview();
const { State } = await import("../src/core/state.ts");
const { Bridge } = await import("../src/core/bridge.ts");
const { Todos, saveTodos } = await import("../src/core/todos.ts");
const { buildTasks } = await import("../src/views/tasks.ts");

const task = () => ({ id: "t1", title: "Water", time: "", daily: false, doneDay: "", notifiedDay: "" });
const note = () => ({ id: "n1", title: "List", text: "milk", updatedAt: 1 });
let stored;
let save;
let keyboard;
Bridge.todoLoad = async () => structuredClone(stored);
Bridge.todoSave = async (next) => save(next);

let view;
beforeEach(async () => {
  stored = { tasks: [task()], notes: [note()] };
  save = async (next) => (stored = structuredClone(next));
  Todos.tasks = structuredClone(stored.tasks);
  Todos.notes = structuredClone(stored.notes);
  Todos.loaded = true;
  keyboard = [];
  State.mode = "expanded";
  State.view = "tasks";
  view = buildTasks({ keyboard: (on) => keyboard.push(on), holdOpen() {}, blip() {} });
  document.body.replaceChildren(view.el);
  view.sync();
  await settle();
});

const card = (kind) => view.el.find(".tk-card")[kind === "task" ? 0 : 1];
const editor = (kind) => card(kind).find(".tk-editor")[0];
const title = (kind) => editor(kind).querySelectorAll("input")[0];
const isOpen = (kind) => card(kind).classList.contains("editing");
const press = async (el) => { assert.ok(el); el.fire("click"); await settle(); };
const button = (kind, text) => editor(kind).querySelectorAll(".tk-btn").findLast((b) => b.textContent === text);
const add = (kind) => press(card(kind).find(".tk-add")[0]);
const rowOf = (kind) => card(kind).find(kind === "task" ? ".tk-item" : ".tk-note")[0];
const row = (kind) => press(rowOf(kind));
/** Another tab; "fold": the island folds first, and opens again on its usual view. */
const away = async (how) => {
  if (how === "fold") { State.mode = "compact"; view.sync(); State.mode = "expanded"; }
  State.view = "overview";
  view.sync();
  await settle();
};
const back = async () => { State.view = "tasks"; State.mode = "expanded"; view.sync(); await settle(); };
const errors = () => view.el.find(".tk-error").filter((e) => !e.hidden).map((e) => e.textContent);
/** A key on `target`, as it reaches `el`; true when `el` took it. */
const key = (el, target, name) => {
  let taken = false;
  const event = { key: name, target, repeat: false, preventDefault: () => (taken = true), stopPropagation() {} };
  for (const fn of el.listeners.get("keydown") ?? []) fn(event);
  return taken;
};

for (const kind of ["task", "note"]) {
  const list = `${kind}s`;
  for (const how of ["tab", "fold"]) {
    test(`a new ${kind} being written comes back after the ${how === "tab" ? "tab changes" : "island folds"}`, async () => {
      await add(kind);
      title(kind).value = "Half written";
      await away(how);
      assert.equal(isOpen(kind), false);
      assert.equal(keyboard.at(-1), false, "the keyboard goes back to the app in use");
      const asked = keyboard.length;
      await back();
      assert.equal(isOpen(kind), true);
      assert.equal(title(kind).value, "Half written");
      assert.equal(keyboard.length, asked, "and is not taken again until the editor is clicked");
      editor(kind).fire("pointerdown");
      assert.equal(keyboard.at(-1), true);
      await press(button(kind, "Save"));
      assert.deepEqual(stored[list].map((x) => x.title), [kind === "task" ? "Water" : "List", "Half written"]);
      await add(kind);
      assert.equal(title(kind).value, "", "a saved draft is gone");
    });
  }

  test(`an edited ${kind} saves over its own entry, and Cancel drops the draft`, async () => {
    await row(kind);
    title(kind).value = "Edited";
    await away();
    await back();
    await press(button(kind, "Save"));
    assert.deepEqual(stored[list].map((x) => x.title), ["Edited"]);
    await row(kind);
    title(kind).value = "Never mind";
    await away();
    await back();
    await press(button(kind, "Cancel"));
    await row(kind);
    assert.equal(title(kind).value, "Edited");
  });

  for (const gone of [false, true]) {
    test(`an old draft never replaces a ${kind} ${gone ? "deleted" : "changed"} since`, async () => {
      await row(kind);
      title(kind).value = "Old draft";
      await away();
      Todos[list] = gone ? [] : Todos[list].map((x) => ({ ...x, title: "Newer" }));
      await back();
      assert.equal(title(kind).value, "Old draft");
      await press(button(kind, "Save"));
      assert.deepEqual(stored[list].map((x) => x.title), gone ? ["Old draft"] : ["Newer", "Old draft"]);
    });
  }

  test(`a ${kind} changed while its editor is open is not overwritten`, async () => {
    await row(kind);
    title(kind).value = "Mine";
    Todos[list] = Todos[list].map((x) => ({ ...x, title: "Newer" }));
    await press(button(kind, "Save"));
    assert.deepEqual(stored[list].map((x) => x.title), ["Newer", "Mine"]);
  });

  test(`a ${kind} that could not be saved says so and stays in the editor`, async () => {
    const accept = save;
    save = async () => null;
    await add(kind);
    title(kind).value = "Keep me";
    await press(button(kind, "Save"));
    assert.deepEqual(errors(), ["Couldn't save"]);
    assert.equal(isOpen(kind), true);
    assert.equal(title(kind).value, "Keep me");
    save = accept;
    await press(button(kind, "Save"));
    assert.deepEqual(errors(), []);
    assert.equal(isOpen(kind), false);
    assert.equal(stored[list].at(-1).title, "Keep me");
  });

  for (const name of ["Enter", " "]) {
    test(`a ${kind}'s row opens from the keyboard with ${name === " " ? "Space" : name}`, async () => {
      const el = rowOf(kind);
      el.click = () => el.fire("click");
      assert.equal(el.getAttribute("role"), "button");
      assert.equal(el.getAttribute("tabindex"), "0");
      assert.equal(key(el, el, name), true);
      assert.equal(isOpen(kind), true);
    });
  }
}

test("a key on a button inside a task's row does not open the row", async () => {
  // Due and unanswered: the row has its +5 min button besides the tick.
  Todos.tasks = [{ ...task(), time: "00:00", notifiedDay: new Date().toLocaleDateString("sv") }];
  view.sync();
  const el = rowOf("task");
  el.click = () => el.fire("click");
  const inside = el.find("button");
  assert.equal(inside.length, 2);
  for (const b of inside) for (const name of ["Enter", " "]) {
    assert.equal(key(el, b, name), false, "the button gets its own key");
    assert.equal(isOpen("task"), false);
  }
});

test("an editor left untouched does not come back", async () => {
  await row("task");
  await away();
  await back();
  assert.equal(isOpen("task"), false);
});

test("a write that throws does not block the next one", async () => {
  const accept = save;
  save = async () => { throw new Error("disk"); };
  assert.equal(await saveTodos({ tasks: [], notes: [] }), false);
  save = accept;
  assert.equal(await saveTodos({ tasks: [], notes: [] }), true);
});
