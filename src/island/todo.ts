// Raise reminders when their due time arrives, including snoozed reminders.
import { Sound } from "../core/sound";
import { Notices } from "../core/notifications";
import { language, t } from "../i18n/i18n";
import { State } from "../core/state";
import type { IslandViewName } from "../core/layout";
import { enqueueAlert } from "./alert-queue";
import { Todos, dueTasks, hasPendingReminders, intervalMinutes, loadTodos, markReminded, nextReminderTime, saveTodos } from "../core/todos";

/** The notice that the reminders could not be written; there is one at most. */
const UNSAVED = "todo/unsaved";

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
    for (const task of due) {
      const minutes = intervalMinutes(task);
      const scheduled = task.snoozedUntil || (minutes ? task.nextReminderAt : undefined);
      const time = scheduled ? new Date(scheduled).toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" }) : task.time;
      const today = new Date(now);
      const [hour,minute] = task.time.split(":").map(Number);
      today.setHours(hour||0,minute||0,0,0);
      const frequency = task.repeatHours && !task.repeatMinutes ? t("Every {0} h", { 0: task.repeatHours })
        : minutes ? t("Every {0} min", { 0: minutes }) : task.daily ? t("Every day") : t("Once");
      Notices.add({
      key: `reminder/${task.id}/${scheduled || `${now.toDateString()}/${task.time}`}`,
      kind: "reminders", source: "Nubo", title: task.title, detail: `${t("Reminder")} · ${time} · ${frequency}`,
      scheduledAt: scheduled || today.getTime(),
      important: true, target: "alarm",
      });
    }
    const ids = new Set(due.map((task) => task.id));
    // Mark before saving so a failed write cannot ring on every check.
    Todos.tasks = Todos.tasks.map((task) => ids.has(task.id)
      ? markReminded(task, now) : task);
    void saveTodos({ tasks: Todos.tasks, notes: Todos.notes }).then((saved) => {
      if (saved) {
        const old = Notices.items.find((item) => item.key === UNSAVED);
        if (old) Notices.remove(old.id);
        return;
      }
      // In the notification list, never over the alarm that is ringing.
      Notices.add({
        key: UNSAVED, kind: "nubo", source: "Nubo", title: t("Couldn't save"),
        detail: t("Your reminders could not be saved: one that already rang may ring again when Nubo restarts."),
        important: false, target: "tasks",
      });
    });
    Sound.play("question");
    enqueueAlert(() => { if (hasPendingReminders()) island.alert("alarm"); });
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
