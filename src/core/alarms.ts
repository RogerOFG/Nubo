import { Todos, dayOf, intervalMinutes, pendingReminder, postponeReminder, saveTodos, type Task } from "./todos";
import { Notices } from "./notifications";

export function pendingAlarms(): Task[] {
  return Todos.tasks.filter(task => pendingReminder(task));
}

export function alarmTime(task: Task): string {
  const occurrence = Notices.items.find(item => item.kind === "reminders" && item.key.startsWith(`reminder/${task.id}/`) && Number.isFinite(item.scheduledAt));
  if (occurrence?.scheduledAt) return new Date(occurrence.scheduledAt).toTimeString().slice(0,5);
  const minutes = intervalMinutes(task);
  const previous = minutes && task.nextReminderAt ? task.nextReminderAt - minutes * 60_000 : 0;
  return previous ? new Date(previous).toTimeString().slice(0, 5) : task.time;
}

/** Only an actual successful action resolves an alarm, never folding its card. */
export async function respondToAlarm(id: string, action: "done" | 5 | 10, now = new Date()): Promise<boolean> {
  const task = pendingAlarms().find(task => task.id === id);
  if (!task) return false;
  const next = action !== "done" ? postponeReminder(task, now.getTime(), action)
    : intervalMinutes(task) ? { ...task, notifiedDay: "", snoozedUntil: undefined }
    : { ...task, doneDay: dayOf(now), snoozedUntil: undefined };
  const saved = await saveTodos({tasks:Todos.tasks.map(task => task.id === id ? next : task), notes:Todos.notes});
  if (!saved) return false;
  for (const notice of Notices.items.filter(item => item.key.startsWith(`reminder/${id}/`))) Notices.markRead(notice.id);
  return true;
}
