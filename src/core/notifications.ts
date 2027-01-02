import { State } from "./state";
import { Todos, pendingReminder } from "./todos";
import type { IslandViewName } from "./layout";

export type NoticeKind = "agents" | "reminders" | "updates" | "integrations" | "nubo";
export interface Notice {
  id: string;
  key: string;
  kind: NoticeKind;
  source: string;
  title: string;
  detail: string;
  at: number;
  scheduledAt?: number;
  read: boolean;
  important: boolean;
  view?: IslandViewName;
  pill?: string;
  request?: string;
  /** "terminal": the request moved there; opening it opens the session's terminal. */
  target?: "alarm" | "tasks" | "update" | "recap" | "whatsNew" | "approval" | "terminal";
}

const KEY = "nubo.notifications.v1";
const LIMIT = 200;
const RETENTION = 30 * 86400_000;
const KINDS = new Set(["agents", "reminders", "updates", "integrations", "nubo"]);
const TARGETS = new Set(["alarm", "tasks", "update", "recap", "whatsNew", "approval", "terminal"]);
const VIEWS = new Set(["alarm", "overview", "finished", "error", "question", "approval", "note", "tasks", "recap", "update", "whatsNew"]);

function read(): Notice[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((x): x is Notice => x && typeof x.id === "string" &&
      typeof x.key === "string" && KINDS.has(x.kind) && typeof x.source === "string" &&
      typeof x.title === "string" && typeof x.detail === "string" &&
      Number.isFinite(x.at) && x.at > Date.now() - RETENTION &&
      typeof x.read === "boolean" && typeof x.important === "boolean" &&
      (x.view === undefined || VIEWS.has(x.view)) &&
      (x.target === undefined || TARGETS.has(x.target)) &&
      (x.pill === undefined || typeof x.pill === "string") &&
      (x.request === undefined || typeof x.request === "string"))
      .sort((a, b) => b.at - a.at).slice(0, LIMIT);
  } catch {
    return [];
  }
}

let items = read();
let revision = 0;
// A visible alert is still waiting for an answer, rather than missed. This is
// deliberately transient: a restart turns unhandled alerts into unread history.
const presented = new Set<string>();
let presentedView: IslandViewName | null = null;
function forView(view: IslandViewName, pill?: string | null, request?: string): Notice | undefined {
  const alarm = view === "alarm" ? Todos.tasks.find(task => pendingReminder(task)) : undefined;
  return items.find((item) => {
    if (view === "alarm") return !!alarm && item.key.startsWith(`reminder/${alarm.id}/`);
    if ((view === "approval" || view === "question") && request) return item.request === request;
    if (item.view) return item.view === view && (!item.pill || item.pill === pill);
    if (view === "finished" || view === "error") return item.kind === "agents" && item.pill === pill && !item.target;
    if (view === "recap" || view === "update" || view === "whatsNew") return item.target === view;
    if (view === "tasks") return item.target === "tasks";
    if (view === "note") return item.key.startsWith("note/");
    return false;
  });
}
/** Changes arriving within this time of a write share the next one. */
const SAVE_EVERY = 300;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let unsaved = false;
function write() {
  unsaved = false;
  try { localStorage.setItem(KEY, JSON.stringify(items)); } catch { /* This run still keeps its history. */ }
}
/**
 * The first change after a quiet moment is written at once, so a lone notice
 * is never at risk; the rest of a burst is written together.
 */
function save() {
  unsaved = true;
  if (saveTimer !== null) return;
  write();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (unsaved) save();
  }, SAVE_EVERY);
}
function flush() {
  if (unsaved) write();
}
if (typeof window !== "undefined") {
  window.addEventListener?.("pagehide", flush);
  // It bubbles up from the document.
  window.addEventListener?.("visibilitychange", flush);
}
/** `stored`: whether the history itself changed, and not only what is on screen. */
function changed(stored = true) {
  revision++;
  if (stored) save();
  State.notify();
}

export const Notices = {
  get items(): readonly Notice[] { return items; },
  get revision() { return revision; },
  get unread() { return items.filter((item) => !item.read && !presented.has(item.id)).length; },
  /** What the agents said that nobody has seen yet: the closed and compact island count it. */
  get unreadAgents() { return items.filter((item) => item.kind === "agents" && !item.read && !presented.has(item.id)).length; },
  isUnread(item: Notice) { return !item.read && !presented.has(item.id); },
  present(view: IslandViewName, pill?: string | null, request?: string, noticeId?: string) {
    const item = noticeId ? items.find((entry) => entry.id === noticeId) : forView(view, pill, request);
    if (presentedView === view && presented.size === (item ? 1 : 0) && (!item || presented.has(item.id))) return;
    presented.clear();
    presentedView = view;
    if (item) presented.add(item.id);
    changed(false);
  },
  finishPresentation() {
    if (!presented.size) return;
    presented.clear();
    presentedView = null;
    changed(false);
  },
  currentId(view: IslandViewName, pill?: string | null, request?: string) {
    const active = presentedView === view ? items.find((item) => presented.has(item.id)) : undefined;
    return (active ?? forView(view, pill, request))?.id;
  },
  acknowledge(view: IslandViewName, pill?: string | null, request?: string) {
    const id = this.currentId(view, pill, request);
    if (id) this.markRead(id);
  },
  acknowledgeRequest(request: string) {
    for (const item of items.filter((entry) => entry.request === request)) this.markRead(item.id);
  },
  add(input: Omit<Notice, "id" | "at" | "read">, at = Date.now()) {
    const previous = items.find((item) => item.key === input.key && item.at > at - RETENTION);
    const value = {
      ...input, source: input.source.slice(0, 100), title: input.title.slice(0, 180),
      detail: input.detail.trim() ? input.detail.slice(0, 2000) : previous?.detail ?? "",
      id: previous?.id ?? crypto.randomUUID(), at: previous?.at ?? at, read: previous?.read ?? false,
    };
    if (previous && JSON.stringify(previous) === JSON.stringify(value)) return previous;
    items = [value, ...items.filter((item) => item.id !== previous?.id && item.at > Date.now() - RETENTION)]
      .filter((item) => item.at > Date.now() - RETENTION)
      .sort((a, b) => b.at - a.at).slice(0, LIMIT);
    changed();
    return value;
  },
  markRead(id?: string) {
    if (!items.some((item) => !item.read && (!id || item.id === id))) return;
    items = items.map((item) => (!id || item.id === id) ? { ...item, read: true } : item);
    if (id) presented.delete(id); else presented.clear();
    changed();
  },
  remove(id: string) {
    items = items.filter((item) => item.id !== id);
    changed();
  },
  clearRead() {
    items = items.filter((item) => !item.read);
    changed();
  },
  /** Writes what is still waiting to be saved. */
  flush,
};
