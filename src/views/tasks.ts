// The Tasks tab: tasks on the left (tick them off, a time to be reminded at,
// every day or once) and notes on the right, both in view at once.
//
// "+" starts a new one and a click on a row opens its editor, which replaces
// the list in its card. The editor takes the keyboard (as the chat field does)
// and gives it back when it closes or the tab changes.

import { h, clear, svg } from "./dom";
import { ICONS } from "./icons";
import { Sound } from "../core/sound";
import { State } from "../core/state";
import { Notices } from "../core/notifications";
import { buildTimePicker } from "./time-picker";
import { createNoteEditor, stripMarkdownPreview } from "./note-editor";
import {
  Todos, counts, dayOf, firstIntervalReminder, intervalMinutes, isDone, isOverdue, loadTodos, newId, pendingReminder, postponeReminder, saveTodos, tasksFor, type Note, type Task,
} from "../core/todos";
import { t, tl, type Msg } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";

const MAX_TITLE = 120;
const MAX_NOTE = 5000;

function reminderTime(task: Task): string {
  const next = task.snoozedUntil || task.nextReminderAt;
  const interval = intervalMinutes(task);
  const at = interval && next && pendingReminder(task) ? next - interval * 60_000 : next;
  return at ? new Date(at).toTimeString().slice(0, 5) : task.time;
}

export function buildTasks(actions: ViewActions): ViewHost {
  // ── Tasks card ──────────────────────────────────────────────────────────────
  const counter = h("span", { class: "tk-count" });
  const addTask = h("button", { class: "tk-add", title: tl("New task") }, svg(ICONS.plus, 11, { stroke: 2.4 }));
  const taskList = h("div", { class: "tk-list" });

  const taskTitle = h("input", { class: "tk-input", type: "text", placeholder: tl("What needs doing?"), spellcheck: false }) as HTMLInputElement;
  taskTitle.maxLength = MAX_TITLE;
  const taskTime = buildTimePicker();
  const frequency = h("select", { class: "tk-input tk-frequency", "aria-label": tl("Frequency") },
    h("option", { value: "once", text: tl("Once") }),
    h("option", { value: "daily", text: tl("Every day") }),
    h("option", { value: "interval", text: tl("Repeat at intervals") }),
  );
  const intervalAmount = h("input", { class: "tk-input tk-interval-amount", type: "number", min: "1", step: "1", required: true, "aria-label": tl("Repeat interval") });
  const intervalUnit = h("select", { class: "tk-input", "aria-label": tl("Interval unit") },
    h("option", { value: "minutes", text: tl("Minutes") }),
    h("option", { value: "hours", text: tl("Hours") }),
  );
  const intervalRow = h("div", { class: "tk-editor-row tk-interval", hidden: true }, intervalAmount, intervalUnit);
  const taskSave = h("button", { class: "tk-btn primary", text: tl("Save") });
  const taskCancel = h("button", { class: "tk-btn", text: tl("Cancel") });
  const taskDelete = h("button", { class: "tk-btn danger", text: tl("Delete") });
  const taskEditor = h(
    "div",
    { class: "tk-editor" },
    taskTitle,
    h("div", { class: "tk-editor-row tk-schedule-row" }, taskTime.el, frequency),
    intervalRow,
    h("div", { class: "tk-editor-row" }, taskSave, taskCancel, taskDelete),
  );
  const taskCard = h(
    "div",
    { class: "card tk-card" },
    h("div", { class: "tk-head" }, h("b", { text: tl("Tasks") }), counter, h("div", { class: "grow" }), addTask),
    taskList,
    taskEditor,
  );

  // ── Notes card ──────────────────────────────────────────────────────────────
  const expandNotes = h("button", { class: "tk-expand", "aria-pressed": "false", title: tl("Expand notes") }, svg(ICONS.expand, 12, { stroke: 2 }));
  const addNote = h("button", { class: "tk-add", title: tl("New note") }, svg(ICONS.plus, 11, { stroke: 2.4 }));
  const noteList = h("div", { class: "tk-list" });
  const noteTitle = h("input", { class: "tk-input tk-note-title", type: "text", placeholder: tl("Title"), spellcheck: false }) as HTMLInputElement;
  noteTitle.maxLength = MAX_TITLE;
  let syncToolStates: ((f: { strong: boolean; em: boolean; code: boolean; heading: boolean; bullet: boolean; check: boolean }) => void) | null = null;
  const noteBody = createNoteEditor({
    placeholder: t("Write your note…"),
    maxLength: MAX_NOTE,
    onSave: () => void saveNote(),
    onEscape: () => closeNote(),
    onFormatsChange: (f) => syncToolStates?.(f),
  });

  // Compact toolbar placed to the right of the title when notes are expanded.
  const toolBtn = (label: string | Node, title: string | Msg, onClick: () => void, cls = "tk-tool") => {
    const btn = typeof label === "string"
      ? h("button", { class: cls, type: "button", title, text: label })
      : h("button", { class: cls, type: "button", title }, label);
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", onClick);
    return btn;
  };
  const ZOOM_STEPS = [10, 12.5, 15, 18, 22];
  let zoomIndex = 1;
  const applyZoom = () => {
    const size = `${ZOOM_STEPS[zoomIndex]}px`;
    noteBody.el.style.setProperty("--note-size", size);
    noteBody.el.style.fontSize = size;
    zoomOutBtn.disabled = zoomIndex <= 0;
    zoomInBtn.disabled = zoomIndex >= ZOOM_STEPS.length - 1;
  };
  const boldBtn = toolBtn("B", tl("Bold"), () => noteBody.applyInline("strong"), "tk-tool tk-tool-b");
  const italicBtn = toolBtn("I", tl("Italic"), () => noteBody.applyInline("em"), "tk-tool tk-tool-i");
  const headingBtn = toolBtn("H", tl("Heading"), () => noteBody.toggleBlock("heading"));
  const bulletBtn = toolBtn("•", tl("Bullet list"), () => noteBody.toggleBlock("bullet"));
  const checkBtn = toolBtn("☐", tl("Checklist"), () => noteBody.toggleBlock("check"));
  const codeBtn = toolBtn("<>", tl("Inline code"), () => noteBody.applyInline("code"), "tk-tool tk-tool-code");
  const zoomOutBtn = toolBtn("A−", tl("Zoom out"), () => {
    if (zoomIndex > 0) { zoomIndex--; applyZoom(); }
  }, "tk-tool tk-tool-zoom");
  const zoomInBtn = toolBtn("A+", tl("Zoom in"), () => {
    if (zoomIndex < ZOOM_STEPS.length - 1) { zoomIndex++; applyZoom(); }
  }, "tk-tool tk-tool-zoom");
  const barSave = h("button", { class: "tk-tool-save", type: "button", text: tl("Save") });
  const barCollapse = h("button", { class: "tk-tool tk-tool-collapse", type: "button", title: tl("Restore split view") }, svg(ICONS.collapse, 12, { stroke: 2 }));
  syncToolStates = (f) => {
    boldBtn.classList.toggle("on", f.strong);
    italicBtn.classList.toggle("on", f.em);
    headingBtn.classList.toggle("on", f.heading);
    bulletBtn.classList.toggle("on", f.bullet);
    checkBtn.classList.toggle("on", f.check);
    codeBtn.classList.toggle("on", f.code);
  };
  applyZoom();

  const noteTools = h(
    "div",
    { class: "tk-note-tools" },
    boldBtn, italicBtn, headingBtn, bulletBtn, checkBtn, codeBtn,
    h("span", { class: "tk-tool-sep" }),
    zoomOutBtn, zoomInBtn,
    h("span", { class: "tk-tool-sep" }),
    barSave, barCollapse,
  );
  const noteBar = h("div", { class: "tk-note-bar" }, noteTitle, noteTools);

  const noteSave = h("button", { class: "tk-btn primary", text: tl("Save") });
  const noteCancel = h("button", { class: "tk-btn", text: tl("Cancel") });
  const noteDelete = h("button", { class: "tk-btn danger", text: tl("Delete") });
  const noteEditor = h(
    "div",
    { class: "tk-editor tk-note-editor" },
    noteBar,
    noteBody.el,
    h("div", { class: "tk-editor-row tk-note-footer" }, noteSave, noteCancel, noteDelete),
  );
  const noteCard = h(
    "div",
    { class: "card tk-card tk-notes-card" },
    h("div", { class: "tk-head tk-notes-head" }, h("b", { text: tl("Notes") }), h("div", { class: "grow" }), expandNotes, addNote),
    noteList,
    noteEditor,
  );

  const rowEl = h("div", { class: "tk-row" }, taskCard, noteCard);
  const el = h("div", { class: "view" }, rowEl);

  // ── State ───────────────────────────────────────────────────────────────────
  let editingTask: { id: string | null; shownTime: string } | null = null;
  let editingNote: { id: string | null } | null = null;
  let notesExpanded = false;
  let headerPeek = false;
  let headerHideTimer: number | null = null;
  let contentHost: HTMLElement | null = null;
  let loading = false;
  let timer: number | null = null;

  function setHeaderPeek(on: boolean) {
    if (headerHideTimer != null) {
      window.clearTimeout(headerHideTimer);
      headerHideTimer = null;
    }
    if (headerPeek === on) return;
    headerPeek = on;
    contentHost?.classList.toggle("notes-header-peek", on);
  }

  function onContentPointerMove(e: PointerEvent) {
    if (!notesExpanded || State.view !== "tasks" || !contentHost) return;
    const rect = contentHost.getBoundingClientRect();
    const y = e.clientY - rect.top;
    if (y <= 14) {
      setHeaderPeek(true);
    } else if (headerPeek && y > 46) {
      if (headerHideTimer == null) {
        headerHideTimer = window.setTimeout(() => {
          headerHideTimer = null;
          setHeaderPeek(false);
        }, 180);
      }
    } else if (headerPeek && y <= 46 && headerHideTimer != null) {
      window.clearTimeout(headerHideTimer);
      headerHideTimer = null;
    }
  }

  function onContentPointerLeave() {
    if (!headerPeek) return;
    if (headerHideTimer == null) {
      headerHideTimer = window.setTimeout(() => {
        headerHideTimer = null;
        setHeaderPeek(false);
      }, 180);
    }
  }

  function syncFocusChrome() {
    const host = el.closest?.("#content") as HTMLElement | null;
    if (host && host !== contentHost) {
      contentHost?.removeEventListener("pointermove", onContentPointerMove);
      contentHost?.removeEventListener("pointerleave", onContentPointerLeave);
      contentHost = host;
      contentHost.addEventListener("pointermove", onContentPointerMove);
      contentHost.addEventListener("pointerleave", onContentPointerLeave);
    }
    const active = notesExpanded && State.view === "tasks" && State.mode === "expanded";
    contentHost?.classList.toggle("notes-focus", active);
    if (!active) setHeaderPeek(false);
  }

  function setNotesExpanded(expanded: boolean) {
    if (notesExpanded === expanded) return;
    notesExpanded = expanded;
    if (expanded && editingTask) closeTask();
    rowEl.classList.toggle("notes-expanded", notesExpanded);
    expandNotes.classList.toggle("on", notesExpanded);
    expandNotes.setAttribute("aria-pressed", String(notesExpanded));
    expandNotes.title = notesExpanded ? t("Restore split view") : t("Expand notes");
    clear(expandNotes);
    expandNotes.append(svg(notesExpanded ? ICONS.collapse : ICONS.expand, 12, { stroke: 2 }));
    syncFocusChrome();
  }

  const editing = () => editingTask != null || editingNote != null;

  function keyboard() {
    const on = editing();
    actions.keyboard(on);
    actions.holdOpen(on);
  }

  async function persist(next: { tasks?: Task[]; notes?: Note[] }): Promise<boolean> {
    const ok = await saveTodos({ tasks: next.tasks ?? Todos.tasks, notes: next.notes ?? Todos.notes });
    if (!ok) Sound.play("error");
    else State.notify();
    render();
    return ok;
  }

  // Tasks
  function updateScheduleFields() {
    intervalRow.hidden = frequency.value !== "interval";
    intervalAmount.max = intervalUnit.value === "hours" ? "168" : "10080";
  }

  function openTask(task: Task | null) {
    if (notesExpanded) setNotesExpanded(false);
    closeNote(false);
    const interval = task ? intervalMinutes(task) : 0;
    const shownTime = task ? (interval ? task.time : reminderTime(task)) : "";
    editingTask = { id: task?.id ?? null, shownTime };
    frequency.value = interval ? "interval" : task?.daily ? "daily" : "once";
    const inHours = !!task?.repeatHours && !task.repeatMinutes;
    intervalUnit.value = inHours ? "hours" : "minutes";
    intervalAmount.value = String(inHours ? interval / 60 : interval || 45);
    taskTitle.value = task?.title ?? "";
    taskTime.setValue(shownTime);
    taskTime.close();
    taskDelete.style.display = task ? "" : "none";
    updateScheduleFields();
    render();
    keyboard();
    window.setTimeout(() => taskTitle.focus(), 80);
  }

  function closeTask(release = true) {
    if (!editingTask) return;
    taskTime.close();
    editingTask = null;
    render();
    if (release) keyboard();
  }

  async function saveTask() {
    const title = taskTitle.value.trim();
    if (!editingTask || title === "") {
      taskTitle.focus();
      return;
    }
    const id = editingTask.id;
    const old = id ? Todos.tasks.find((x) => x.id === id) : undefined;
    const time = taskTime.value;
    const repeating = frequency.value === "interval";
    const daily = frequency.value === "daily";
    if (repeating && !intervalAmount.reportValidity()) return;
    const inHours = intervalUnit.value === "hours";
    const interval = repeating ? intervalAmount.valueAsNumber * (inHours ? 60 : 1) : 0;
    const keepSchedule = old != null && editingTask.shownTime === time && intervalMinutes(old) === interval && old.daily === daily;
    const entry: Task = {
      id: id ?? newId(),
      title,
      time: keepSchedule ? old.time : time,
      daily,
      doneDay: repeating ? "" : old?.doneDay ?? "",
      repeatHours: repeating && inHours ? intervalAmount.valueAsNumber : undefined,
      repeatMinutes: repeating && !inHours ? interval : undefined,
      nextReminderAt: repeating
        ? (keepSchedule ? old.nextReminderAt : undefined) ?? firstIntervalReminder(time, interval, new Date())
        : undefined,
      // A changed time is a new reminder, even if today's had been given.
      notifiedDay: keepSchedule ? old.notifiedDay : "",
      snoozedUntil: keepSchedule ? old.snoozedUntil : undefined,
    };
    const tasks = id ? Todos.tasks.map((x) => (x.id === id ? entry : x)) : [...Todos.tasks, entry];
    if (await persist({ tasks })) closeTask();
  }

  async function toggleDone(task: Task) {
    for (const item of Notices.items.filter((item) => item.key.startsWith(`reminder/${task.id}/`))) Notices.markRead(item.id);
    if (intervalMinutes(task)) {
      await persist({ tasks: Todos.tasks.map((x) => x.id === task.id ? { ...x, notifiedDay: "", snoozedUntil: undefined } : x) });
      return;
    }
    const day = dayOf(new Date());
    const doneNow = isDone(task, day);
    const tasks = Todos.tasks.map((x) => (x.id === task.id ? { ...x, doneDay: doneNow ? "" : day } : x));
    Sound.play(doneNow ? "blip" : "approve");
    await persist({ tasks });
  }

  // Notes
  function openNote(note: Note | null) {
    closeTask(false);
    editingNote = { id: note?.id ?? null };
    noteTitle.value = note?.title ?? "";
    noteBody.el.dataset.placeholder = t("Write your note…");
    noteBody.setValue(note?.text ?? "");
    noteDelete.style.display = note ? "" : "none";
    render();
    keyboard();
    window.setTimeout(() => (note ? noteBody.focus(true) : noteTitle.focus()), 80);
  }

  function closeNote(release = true) {
    if (!editingNote) return;
    editingNote = null;
    render();
    if (release) keyboard();
  }

  async function saveNote() {
    if (!editingNote) return;
    const text = noteBody.getValue();
    if (noteTitle.value.trim() === "" && text.trim() === "") {
      noteBody.focus(true);
      return;
    }
    const id = editingNote.id;
    const entry: Note = { id: id ?? newId(), title: noteTitle.value.trim(), text };
    const notes = id ? Todos.notes.map((x) => (x.id === id ? entry : x)) : [...Todos.notes, entry];
    if (await persist({ notes })) closeNote();
  }

  // ── Drawing ─────────────────────────────────────────────────────────────────
  let renderedTasks: readonly Task[];
  let renderedNotes: readonly Note[];

  function render() {
    renderedTasks = Todos.tasks;
    renderedNotes = Todos.notes;
    const now = new Date();
    const day = dayOf(now);
    const [done, total] = counts(Todos.tasks, day);
    counter.textContent = total > 0 ? `${done}/${total}` : "";
    counter.classList.toggle("all", total > 0 && done === total);

    taskCard.classList.toggle("editing", editingTask != null);
    noteCard.classList.toggle("editing", editingNote != null);

    clear(taskList);
    const list = tasksFor(Todos.tasks, day);
    // Open ones first, in the order they were added; those done sink to the end.
    for (const task of [...list.filter((x) => !isDone(x, day)), ...list.filter((x) => isDone(x, day))]) {
      const isOn = isDone(task, day);
      const check = h("button", { class: isOn ? "tk-check on" : "tk-check", title: t("Done") }, isOn ? svg(ICONS.check, 11, { stroke: 2.8 }) : null);
      const interval = intervalMinutes(task);
      if (interval && !pendingReminder(task, day)) check.disabled = true;
      check.addEventListener("click", (e) => {
        e.stopPropagation();
        void toggleDone(task);
      });
      const pending = pendingReminder(task, day);
      const late = isOverdue(task, now) && !task.snoozedUntil;
      const postpone = pending ? h("button", {
        class: "tk-snooze", text: "+5 min",
        title: t("in {m} min", { m: 5 }),
        onclick: (event: Event) => {
          event.stopPropagation();
          for (const item of Notices.items.filter((item) => item.key.startsWith(`reminder/${task.id}/`))) Notices.markRead(item.id);
          void persist({ tasks: Todos.tasks.map((entry) => entry.id === task.id ? postponeReminder(entry) : entry) });
        },
      }) : null;
      const row = h(
        "div",
        { class: `tk-item${isOn ? " done" : ""}${pending ? " ring" : ""}` },
        check,
        h("span", { class: "tk-title", text: task.title }),
        task.time || interval ? h("span", {
          class: late ? "tk-when late" : "tk-when",
          text: reminderTime(task),
        }) : null,
        task.daily || interval ? h("span", {
          class: "tk-rep",
          title: task.repeatHours && !task.repeatMinutes ? t("Every {0} h", { 0: task.repeatHours }) : interval ? t("Every {0} min", { 0: interval }) : t("Every day"),
        }, svg(ICONS.arrowClockwise, 11, { stroke: 2 })) : null,
        postpone,
      );
      row.addEventListener("click", () => openTask(task));
      taskList.append(row);
    }
    if (list.length === 0) taskList.append(h("div", { class: "tk-empty", text: t("No tasks yet. Press + to add one.") }));

    clear(noteList);
    for (const note of Todos.notes) {
      const first = stripMarkdownPreview(note.text);
      const row = h(
        "div",
        { class: "tk-note" },
        h("span", { class: "tk-title", text: note.title || first }),
        note.title && first ? h("span", { class: "tk-preview", text: first }) : null,
      );
      row.addEventListener("click", () => openNote(note));
      noteList.append(row);
    }
    if (Todos.notes.length === 0) noteList.append(h("div", { class: "tk-empty", text: t("No notes yet. Press + to add one.") }));
  }

  async function reload() {
    if (loading) return;
    loading = true;
    await loadTodos();
    loading = false;
    render();
  }

  // ── Wiring ──────────────────────────────────────────────────────────────────
  addTask.addEventListener("click", () => {
    actions.blip();
    openTask(null);
  });
  addNote.addEventListener("click", () => {
    actions.blip();
    openNote(null);
  });
  expandNotes.addEventListener("click", () => {
    actions.blip();
    setNotesExpanded(!notesExpanded);
  });
  frequency.addEventListener("change", updateScheduleFields);
  intervalUnit.addEventListener("change", updateScheduleFields);
  taskSave.addEventListener("click", () => void saveTask());
  taskCancel.addEventListener("click", () => closeTask());
  taskDelete.addEventListener("click", () => {
    const id = editingTask?.id;
    if (!id) return;
    void persist({ tasks: Todos.tasks.filter((x) => x.id !== id) }).then((ok) => ok && closeTask());
  });
  noteSave.addEventListener("click", () => void saveNote());
  noteCancel.addEventListener("click", () => closeNote());
  const deleteCurrentNote = () => {
    const id = editingNote?.id;
    if (!id) return;
    void persist({ notes: Todos.notes.filter((x) => x.id !== id) }).then((ok) => ok && closeNote());
  };
  noteDelete.addEventListener("click", deleteCurrentNote);
  barSave.addEventListener("click", () => void saveNote());
  barCollapse.addEventListener("click", () => {
    actions.blip();
    setNotesExpanded(false);
  });
  const keys = (e: Event) => {
    const key = (e as KeyboardEvent).key;
    if (key === "Escape") {
      e.preventDefault();
      closeTask();
      closeNote();
    } else if (key === "Enter" && (e.target === taskTitle || e.target === intervalAmount)) {
      e.preventDefault();
      void saveTask();
    } else if (key === "Enter" && e.target === noteTitle) {
      e.preventDefault();
      noteBody.focus(true);
    }
    e.stopPropagation(); // Escape closes the editor, not the island
  };
  for (const input of [taskTitle, frequency, intervalAmount, intervalUnit, noteTitle]) input.addEventListener("keydown", keys);

  State.subscribe(() => {
    syncFocusChrome();
    if (State.view !== "tasks" && editing()) {
      closeTask(false);
      closeNote(false);
      keyboard();
    }
  });

  render();
  return {
    el,
    openNewTask: () => openTask(null),
    sync() {
      const shown = State.view === "tasks";
      syncFocusChrome();
      // Leaving the tab with an editor open gives the keyboard back.
      if (!shown && editing()) {
        closeTask(false);
        closeNote(false);
        keyboard();
      }
      if (shown && !Todos.loaded) void reload();
      if (shown && (renderedTasks !== Todos.tasks || renderedNotes !== Todos.notes)) render();
      // Times turn red as they pass: redrawn each half minute while the tab is on screen.
      if (shown && timer == null) timer = window.setInterval(() => !editing() && State.view === "tasks" && render(), 30_000);
      else if (!shown && timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    },
    focus() {
      void reload();
    },
  };
}
