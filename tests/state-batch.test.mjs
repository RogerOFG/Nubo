import assert from "node:assert/strict";
import { test } from "node:test";
import { State } from "../src/core/state.ts";

test("nested state batches publish only the final state", () => {
  const views = [];
  const unsubscribe = State.subscribe(() => views.push(State.view));
  const initial = State.view;
  try {
    State.batch(() => {
      State.view = "overview";
      State.notify();
      State.batch(() => {
        State.view = "tasks";
        State.notify();
      });
      assert.deepEqual(views, []);
    });
    assert.deepEqual(views, ["tasks"]);
  } finally {
    unsubscribe();
    State.view = initial;
  }
});
