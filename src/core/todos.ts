// Tasks and notes (src-tauri/src/todo.rs keeps them in todo.json). The rules
// here are pure — what is done today, what is due — so they can be tested; the
// page's copy and its saving are at the bottom.

import { Bridge } from "./bridge";

export interface Task {
  id: string;
  title: string;
  /** "HH:MM" (24 h), or "" when no fixed time was chosen. */
  time: string;
  /** Comes back every day: done today, open again tomorrow. */
  daily: boolean;
  /** The day ("YYYY-MM-DD") it was ticked off, or "". */
  doneDay: string;
  /** The day it was last reminded: a reminder is once a day. */
  notifiedDay: string;
  snoozedUntil?: number;
  repeatHours?: number;
  repeatMinutes?: number;
  nextReminderAt?: number;
}

export interface Note {
  id: string;
  title: string;
  text: string;
}

export interface TodoData {
  tasks: Task[];
  notes: Note[];
}

/** Local day as "YYYY-MM-DD". */
export function dayOf(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** Minutes after midnight of an "HH:MM", or null when it is not one. */
export function minutesOf(time: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

export function intervalMinutes(task: Task): number {
  return task.repeatMinutes || (task.repeatHours ?? 0) * 60;
}

export function firstIntervalReminder(time: string, minutes: number, now: Date): number {
  const minute = minutesOf(time);
  if (minute == null) return now.getTime() + minutes * 60_000;
  const start = new Date(now);
  start.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
  return advanceInterval(start.getTime(), minutes, now.getTime());
}

function advanceInterval(at: number, minutes: number, now: number): number {
  const interval = minutes * 60_000;
  return at + Math.max(0, Math.floor((now - at) / interval) + 1) * interval;
}

export function markReminded(task: Task, now: Date): Task {
  const minutes = intervalMinutes(task);
  const next = minutes && task.nextReminderAt
    ? advanceInterval(task.nextReminderAt, minutes, now.getTime())
    : task.nextReminderAt;
  return { ...task, notifiedDay: dayOf(now), snoozedUntil: undefined, nextReminderAt: next };
}

/** Ticked off for `day`: a daily task only for that day, any other task for good. */
export function isDone(task: Task, day: string): boolean {
  return !intervalMinutes(task) && (task.daily ? task.doneDay === day : task.doneDay !== "");
}

/**
 * What the list shows on `day`: the daily tasks and the others, except those
 * ticked off on an earlier day (they are done and gone from today's list).
 */
export function tasksFor(tasks: readonly Task[], day: string): Task[] {
  return tasks.filter((t) => intervalMinutes(t) || t.daily || t.doneDay === "" || t.doneDay >= day);
}

/** [done, total] of today's list. */
export function counts(tasks: readonly Task[], day: string): [number, number] {
  const list = tasksFor(tasks, day);
  return [list.filter((t) => isDone(t, day)).length, list.length];
}

/** Open and past its time: shown in red. */
export function isOverdue(task: Task, now: Date): boolean {
  if (intervalMinutes(task)) return pendingReminder(task, dayOf(now));
  const at = minutesOf(task.time);
  return at != null && !isDone(task, dayOf(now)) && now.getHours() * 60 + now.getMinutes() > at;
}

/** Tasks whose time has come and that have not been reminded today. */
export function dueTasks(tasks: readonly Task[], now: Date): Task[] {
  const day = dayOf(now);
  const minute = now.getHours() * 60 + now.getMinutes();
  return tasksFor(tasks, day).filter((t) => {
    if (intervalMinutes(t)) {
      const at = t.snoozedUntil || t.nextReminderAt;
      return !!at && at <= now.getTime();
    }
    const at = minutesOf(t.time);
    const due = t.snoozedUntil ? t.snoozedUntil <= now.getTime() : at != null && at <= minute;
    return due && t.notifiedDay !== day && !isDone(t, day);
  });
}

/** Next local alarm, including a new day's reminder and absolute snoozes. */
export function nextReminderTime(tasks: readonly Task[], now: Date): number | null {
  const day = dayOf(now);
  let next = Infinity;
  for (const task of tasks) {
    if (intervalMinutes(task)) {
      const at = task.snoozedUntil || task.nextReminderAt;
      if (at && Number.isFinite(at)) next = Math.min(next, at);
      continue;
    }
    if (isDone(task, day) && !task.daily) continue;
    const minute = minutesOf(task.time);
    const snooze = task.snoozedUntil;
    if (!snooze && minute == null) continue;
    const when = new Date(now);
    if (task.notifiedDay === day || isDone(task, day)) when.setDate(when.getDate() + 1);
    when.setHours(snooze ? 0 : Math.floor(minute! / 60), snooze ? 0 : minute! % 60, 0, 0);
    next = Math.min(next, Math.max(when.getTime(), snooze ?? 0));
  }
  return Number.isFinite(next) ? next : null;
}

export function pendingReminder(task: Task, day = dayOf(new Date())): boolean {
  if (intervalMinutes(task)) return !!task.notifiedDay && !task.snoozedUntil;
  return task.notifiedDay > task.doneDay && !task.snoozedUntil && !isDone(task, day);
}

export function hasPendingReminders(): boolean {
  const day = dayOf(new Date());
  return Todos.tasks.some((task) => pendingReminder(task, day));
}

export function postponeReminder(task: Task, now = Date.now(), minutes: 5 | 10 = 5): Task {
  return { ...task, notifiedDay: "", snoozedUntil: now + minutes * 60_000 };
}

export function newId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  return c?.randomUUID ? c.randomUUID() : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ── The page's copy ──────────────────────────────────────────────────────────

export const Todos: TodoData & { loaded: boolean } = { tasks: [], notes: [], loaded: false };

let saveOrder = 0;
let saveQueue: Promise<unknown> = Promise.resolve();

export async function loadTodos(): Promise<void> {
  const order = saveOrder;
  await saveQueue;
  const data = await Bridge.todoLoad();
  if (!data || order !== saveOrder) return;
  Todos.tasks = data.tasks;
  Todos.notes = data.notes;
  Todos.loaded = true;
}

/** Saves both lists; false when it could not be written (the page's copy is left as it was). */
export async function saveTodos(next: TodoData): Promise<boolean> {
  const order = ++saveOrder;
  const pending = saveQueue.then(() => Bridge.todoSave(next));
  // A write that failed must not take the ones after it down with it.
  saveQueue = pending.catch(() => null);
  const kept = await saveQueue as TodoData | null;
  if (!kept) return false;
  if (order === saveOrder) {
    Todos.tasks = kept.tasks;
    Todos.notes = kept.notes;
    Todos.loaded = true;
  }
  return true;
}
