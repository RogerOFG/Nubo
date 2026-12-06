// Raise reminders when their due time arrives, including snoozed reminders.
import { Sound } from "../core/sound";
import { State } from "../core/state";
import type { IslandViewName } from "../core/layout";
import { Todos, dueTasks, hasPendingReminders, loadTodos, markReminded, nextReminderTime, saveTodos } from "../core/todos";

export function registerTodoReminders(island: { alert(view: IslandViewName): void; reveal(): void }) {
  let timer: number | undefined;
  let previousTasks = Todos.tasks;
  let previousPause = State.paused;
  let previousLoaded = Todos.loaded;

  const schedule = () => {
    previousTasks = Todos.tasks;
    previousPause = State.paused;
    previousLoaded = Todos.loaded;
    window.clearTimeout(timer);
    timer = undefined;
    if (!Todos.loaded || State.paused) return;
    const now = new Date();
    const next = nextReminderTime(Todos.tasks, now);
    if (next == null) return;
    timer = window.setTimeout(() => {
      check();
      schedule();
    }, Math.min(2_147_483_647, Math.max(0, next - now.getTime())));
  };

  const check = () => {
    if (!Todos.loaded || State.paused) return;
    const now = new Date();
    const due = dueTasks(Todos.tasks, now);
    if (due.length === 0) return;
    const ids = new Set(due.map((task) => task.id));
    // Mark before saving so a failed write cannot ring on every check.
    Todos.tasks = Todos.tasks.map((task) => ids.has(task.id)
      ? markReminded(task, now) : task);
    void saveTodos({ tasks: Todos.tasks, notes: Todos.notes });
    Sound.play("question");
    if (!State.pendingApproval) island.alert("tasks");
    State.notify();
  };

  void loadTodos().then(() => {
    check();
    if (!State.paused && State.mode === "hidden" && hasPendingReminders()) island.reveal();
    State.notify();
    schedule();
  });
  State.subscribe(() => {
    if (previousTasks !== Todos.tasks || previousPause !== State.paused || previousLoaded !== Todos.loaded) {
      schedule();
    }
  });
}
