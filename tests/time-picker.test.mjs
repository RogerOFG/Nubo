import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { buildTimePicker } = await import("../src/views/time-picker.ts");
const click = el => el.fire("click");

test("hours and minutes can be selected without typing punctuation, including midnight", () => {
  const picker = buildTimePicker();
  picker.setValue("19:00");
  click(picker.el.querySelector(".tk-time-trigger"));
  const wheels = picker.el.find(".tk-clock-wheel");
  click(wheels[0].find("button")[0]);
  click(wheels[1].find("button")[5]);
  click(picker.el.find("button").find(button => button.textContent === "OK"));
  assert.equal(picker.value, "00:05");
  assert.equal(picker.el.querySelector(".tk-clock-popup").hidden, true);
});

test("cancelling a draft preserves the saved time and clearing removes its reminder time", () => {
  const picker = buildTimePicker();
  picker.setValue("23:59");
  click(picker.el.querySelector(".tk-time-trigger"));
  click(picker.el.find(".tk-clock-wheel")[0].find("button")[12]);
  click(picker.el.find("button").find(button => button.textContent === "Cancel"));
  assert.equal(picker.value, "23:59");
  click(picker.el.querySelector(".tk-time-trigger"));
  click(picker.el.find("button").find(button => button.textContent === "None"));
  assert.equal(picker.value, "");
});

test("keyboard navigation wraps correctly and Escape only closes the clock", () => {
  const picker = buildTimePicker();
  picker.setValue("23:59");
  click(picker.el.querySelector(".tk-time-trigger"));
  const wheels = picker.el.find(".tk-clock-wheel");
  const key = (el, value) => {
    const event = {key:value, preventDefault(){}, stopPropagation(){ this.stopped = true; }};
    for (const listener of el.listeners.get("keydown") ?? []) listener(event);
    return event;
  };
  key(wheels[0], "ArrowDown");
  key(wheels[1], "ArrowDown");
  assert.equal(picker.el.querySelector(".tk-clock-preview").textContent, "00:00");
  assert.equal(key(picker.el, "Escape").stopped, true);
  assert.equal(picker.value, "23:59");
});

test("saving a task persists the time picked in the clock", async context => {
  const { Bridge } = await import("../src/core/bridge.ts");
  const { Todos } = await import("../src/core/todos.ts");
  const { State } = await import("../src/core/state.ts");
  const { buildTasks } = await import("../src/views/tasks.ts");
  const saved = [];
  context.mock.method(Bridge, "todoSave", async data => { saved.push(data); return data; });
  Todos.tasks=[]; Todos.notes=[]; Todos.loaded=true; State.view="tasks";
  const view = buildTasks({keyboard(){},holdOpen(){},blip(){}});
  view.openNewTask();
  view.el.find("input")[0].value = "Review delivery";
  click(view.el.querySelector(".tk-time-trigger"));
  const wheels = view.el.find(".tk-clock-wheel");
  click(wheels[0].find("button")[19]);
  click(wheels[1].find("button")[45]);
  click(view.el.find("button").find(button => button.textContent === "OK"));
  click(view.el.find("button").find(button => button.textContent === "Save"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved[0].tasks[0].time, "19:45");
  assert.equal(saved[0].tasks[0].title, "Review delivery");
  State.view="overview"; view.sync(); Todos.tasks=[]; Todos.notes=[]; Todos.loaded=false;
});
