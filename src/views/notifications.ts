import { Notices, type Notice, type NoticeKind } from "../core/notifications";
import { State } from "../core/state";
import { pendingAlarms } from "../core/alarms";
import { pillDefinition } from "../core/pills";
import { pillColor } from "../core/pill-colors";
import { BotEngine, hexToRGB } from "../nubo/engine";
import { resolveOutfit } from "../nubo/wardrobe";
import { Recap } from "../recap/recap";
import { Updates } from "../island/update";
import { h, svg } from "./dom";
import { ICONS } from "./icons";
import { language, t, tl } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";
import { saveSettings } from "../core/settings-save";

const COLORS = { agents: "#75cda9", reminders: "#b6a0ef", updates: "#87b9ed", integrations: "#b795db", nubo: "#a69bde" };
function identity(item: Notice) {
  const task = State.tasks.find((entry) => entry.id === item.pill);
  const def = item.pill ? pillDefinition(item.pill) : undefined;
  const color = task?.color ?? (def ? pillColor(def.id, def.color, State.settings.pillColors) : COLORS[item.kind]);
  return { id: item.pill ?? item.source, name: def?.name ?? item.source, color };
}
/** Draw the actual Nubo and its saved outfit once, without 200 animation loops. */
function portrait(item: Notice, compact = false) {
  const who = identity(item);
  const canvas = h("canvas", { class: "notice-avatar-canvas", width: 160, height: 160, "aria-hidden": "true" });
  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  if (ctx) {
    const engine = new BotEngine();
    engine.bodyColor = hexToRGB(who.color);
    engine.setState("idle", true);
    engine.setOutfit(resolveOutfit(State.outfitFor(who.id), new Date()), false);
    engine.update(0);
    ctx.scale(2, 2);
    engine.draw(ctx, 80, 80);
  }
  if (compact) return h("div", { class: "notice-feature-avatar" }, canvas);
  const reminder = item.kind === "reminders";
  const character = h("div", { class: `notice-character${reminder ? " notice-reminder-character" : ""}` }, canvas,
    reminder ? h("span", { class: "notice-clock", "aria-hidden": "true" },
      h("i", { class: "notice-clock-hand" }), h("i", { class: "notice-clock-hour" })) : null);
  return h("div", { class: "notice-avatar" },
    h("div", { class: "notice-avatar-content" }, character,
      h("span", { class: "notice-agent-name", text: who.name })));
}
/** Rows drawn at first, and added each time the end of the list comes near. */
const PAGE = 40;

/** The dates' formats, made once per language: building one costs more than using it. */
let formats: { lang: string; time: Intl.DateTimeFormat; full: Intl.DateTimeFormat; day: Intl.DateTimeFormat } | null = null;
function dates() {
  const lang = language();
  if (formats?.lang !== lang) {
    formats = {
      lang,
      time: new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit" }),
      full: new Intl.DateTimeFormat(lang, {
        year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      }),
      day: new Intl.DateTimeFormat(lang, { day: "numeric", month: "short" }),
    };
  }
  return formats;
}

/**
 * Makes `wanted` the children of `parent`, leaving alone the ones that are in
 * place already: a node taken out and put back loses the focus and its scroll.
 */
function place(parent: Element, wanted: readonly Node[]) {
  const keep = new Set(wanted);
  for (const child of [...parent.childNodes]) if (!keep.has(child)) parent.removeChild(child);
  const now = [...parent.childNodes];
  let tail = 0;
  while (tail < now.length && now[now.length - 1 - tail] === wanted[wanted.length - 1 - tail]) tail++;
  if (tail > 0) {
    // New notices come in at the top: what follows them stays put.
    for (const child of now.slice(0, now.length - tail)) parent.removeChild(child);
    if (wanted.length > tail) parent.prepend(...wanted.slice(0, wanted.length - tail));
    return;
  }
  let head = 0;
  while (head < now.length && now[head] === wanted[head]) head++;
  for (const child of now.slice(head)) parent.removeChild(child);
  parent.append(...wanted.slice(head));
}

export function groupNotices(items: readonly Notice[]): Notice[][] {
  const groups: Notice[][] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    const previous = last?.[last.length - 1];
    if (previous && previous.kind === item.kind && identity(previous).id === identity(item).id &&
        new Date(previous.at).toDateString() === new Date(item.at).toDateString()) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function buildNotifications(actions: ViewActions): ViewHost {
  let kind: NoticeKind | "all" = "all";
  let unread = false;
  let selected: string | null = null;
  let drawn = "";
  const title = h("strong");
  const count = h("span", { class: "notice-total" });
  const markAll = h("button", { class: "notice-action", onclick: () => Notices.markRead() }, svg(ICONS.checklist, 15, { stroke: 1.8 }));
  const clearRead = h("button", { class: "notice-action", onclick: () => Notices.clearRead() }, svg(ICONS.trash, 14, { stroke: 1.7 }));
  const pin = h("button", { class: "notice-action notice-pin", onclick: () => {
    actions.setPinned(!State.isPinned);
    render();
  } }, svg(ICONS.pin, 15, { stroke: 1.7 }));
  const featured = h("div", { class: "notice-featured", hidden: true });
  const filters = h("div", { class: "notice-filters" });
  const list = h("div", { class: "notice-list", role: "list" });
  let limit = PAGE;
  list.addEventListener("scroll", () => {
    if (limit >= Notices.items.length || list.scrollTop + list.clientHeight < list.scrollHeight - 200) return;
    limit += PAGE;
    render();
  });
  const panel = h("section", { class: "notice-panel" },
    h("div", { class: "notice-heading" }, title, count, h("div", { class: "grow" }), featured, markAll, pin, clearRead),
    filters, list);
  const el = h("div", { class: "view notifications-view" }, panel);

  function saveFilters(category: NoticeKind | "all", onlyUnread: boolean) {
    State.settings = {...State.settings,notificationFilter:category,notificationUnread:onlyUnread};
    void saveSettings();
    selected=null;limit=PAGE;list.scrollTop=0;render();
  }

  function open(item: Notice) {
    Notices.markRead(item.id);
    if (item.target === "alarm") { actions.setView(pendingAlarms().length ? "alarm" : "tasks"); return; }
    if (item.target === "recap") { void Recap.open({ alert: actions.setView }, new Date(item.at)); return; }
    if (item.target === "update") { Updates.show(); return; }
    if (item.target === "approval") {
      const pending = State.pendingApproval;
      if (pending && pending.requestId === item.request) actions.setView(pending.questions ? "question" : "approval");
      return;
    }
    if (item.target === "terminal") {
      if (item.pill && State.tasks.some((task) => task.id === item.pill)) { actions.setFocus(item.pill); actions.openTerminal(); }
      return;
    }
    if (item.target) { actions.setView(item.target); return; }
    if (item.pill && State.tasks.some((task) => task.id === item.pill)) {
      actions.setFocus(item.pill); actions.setView("overview");
    }
  }
  function canOpen(item: Notice) {
    return item.target === "approval" ? !!item.request && State.pendingApproval?.requestId === item.request :
      item.target === "terminal" ? !!item.pill && State.tasks.some((task) => task.id === item.pill) :
      !!item.target || !!(item.pill && State.tasks.some((task) => task.id === item.pill));
  }
  const categories = () => [
    ["all", tl("All"), ICONS.layers], ["agents", tl("Agents"), ICONS.terminal],
    ["reminders", tl("Reminders"), ICONS.bell], ["updates", tl("Updates"), ICONS.arrowClockwise],
    ["integrations", tl("Integrations"), ICONS.link], ["nubo", "Nubo", ICONS.cloud],
  ] as const;
  const tabs = categories().map(([value, label, icon]) => ({ value, el: h("button", {
    class: "notice-filter", onclick: () => saveFilters(value, unread),
  }, svg(icon, 12, { stroke: 1.6 }), label) }));
  const unreadTab = h("button", { class: "notice-filter notice-toggle", onclick: () => saveFilters(kind, !unread) },
    svg(ICONS.envelope, 12, { stroke: 1.6 }), tl("Unread"));
  filters.append(...tabs.map((tab) => tab.el), unreadTab);
  let featuredDrawn = "";

  // ── The rows, kept from one drawing to the next ──
  interface Row { el: HTMLElement; summary: HTMLElement; drawn: string; update(item: Notice): void }
  interface Group { el: HTMLElement; entries: HTMLElement; drawn: string }
  let rows = new Map<string, Row>();
  /** By the oldest notice of each: new ones join at the top. */
  let groups = new Map<string, Group>();
  let days = new Map<string, HTMLElement>();
  const empty = h("div", { class: "notice-empty" }, svg(ICONS.bell, 25, { stroke: 1.4 }), h("p", { text: tl("No notifications") }));

  function makeRow(id: string): Row {
    let details: HTMLElement | null = null;
    const heading = h("strong");
    const timeUp = h("span", { class: "notice-time-up", text: tl("Time's up") });
    const titleLine = h("span", { class: "notice-title-line" }, heading);
    const preview = h("span", { class: "notice-preview" });
    const copy = h("span", { class: "notice-copy" }, titleLine);
    const time = h("time");
    const dot = h("i", { class: "notice-unread-dot", "aria-hidden": "true" });
    const summary = h("button", { class: "notice-summary", onclick: () => {
      selected = selected === id ? null : id;
      Notices.markRead(id);
      render();
    } }, copy, h("span", { class: "notice-meta" }, time, dot));
    const el = h("div", { class: "notice-row" }, summary);
    const row: Row = { el, summary, drawn: "", update(item) {
      const expanded = selected === id;
      const unseen = Notices.isUnread(item);
      const openable = expanded && canOpen(item);
      const key = JSON.stringify([language(), item, expanded, unseen, openable]);
      if (row.drawn === key) return;
      row.drawn = key;
      el.className = `notice-row${unseen ? " unread" : ""}`;
      summary.setAttribute("aria-expanded", String(expanded));
      heading.textContent = item.title;
      place(titleLine, item.kind === "reminders" ? [heading, timeUp] : [heading]);
      preview.textContent = item.detail;
      place(copy, !expanded && item.detail ? [titleLine, preview] : [titleLine]);
      time.textContent = dates().time.format(item.at);
      time.title = dates().full.format(item.at);
      dot.hidden = !unseen;
      if (expanded) {
        const buttons = h("div", { class: "notice-row-actions" });
        if (openable) buttons.append(h("button", { class: "notice-action", text: t("Open"), onclick: () => open(item) }));
        buttons.append(h("button", { class: "notice-action", text: t("Delete"), onclick: () => {
          const ids = [...rows.keys()];
          const at = ids.indexOf(id);
          Notices.remove(id);
          render();
          // The button is gone with its row: the keyboard goes on from the next one.
          (rows.get(ids[at + 1]) ?? rows.get(ids[at - 1]))?.summary.focus();
        } }));
        details = h("div", { class: "notice-details" }, h("p", { text: item.detail }), buttons);
      } else details = null;
      place(el, details ? [summary, details] : [summary]);
    } };
    return row;
  }

  function groupFor(items: Notice[]): Group {
    const first = items[0];
    const id = items[items.length - 1].id;
    const who = identity(first);
    const drawn = JSON.stringify([first.kind, who, resolveOutfit(State.outfitFor(who.id), new Date())]);
    const old = groups.get(id);
    if (old?.drawn === drawn) return old;
    const entries = old?.entries ?? h("div", { class: "notice-entries" });
    const el = old?.el ?? h("article", { role: "listitem" });
    el.className = `notice-group notice-${first.kind}`;
    el.setAttribute("style", `--notice-color:${who.color}`);
    place(el, [portrait(first), entries]);
    return { el, entries, drawn };
  }

  function dayHeading(day: string, text: string): HTMLElement {
    const el = days.get(day) ?? h("div", { class: "notice-day" });
    if (el.textContent !== text) el.textContent = text;
    return el;
  }
  function render() {
    const stored=State.settings.notificationFilter;
    kind=(["all","agents","reminders","updates","integrations","nubo"].includes(stored)?stored:"all") as NoticeKind|"all";
    unread=State.settings.notificationUnread===true;
    title.textContent = t("Notifications");
    count.textContent = String(Notices.unread);
    count.hidden = Notices.unread === 0;
    for (const [button, label] of [
      [markAll, t("Mark all as read")], [clearRead, t("Clear read notifications")],
      [pin, t("Pin / unpin notch")],
    ] as const) {
      button.title = label; button.setAttribute("aria-label", label);
    }
    pin.setAttribute("aria-pressed", String(State.isPinned));
    markAll.disabled = !Notices.items.some((item) => !item.read);
    clearRead.disabled = !Notices.items.some((item) => item.read);
    const latest = Updates.status.latest;
    featured.hidden = !latest;
    const update = latest ? Notices.items.find((entry) => entry.key === `update/${latest.version}`) : undefined;
    const featuredKey = JSON.stringify([language(), latest?.version, update?.id, State.settings.pillColors, State.settings.pillOutfits]);
    if (featuredKey === featuredDrawn) { /* As it was. */ }
    else if (latest) {
      const item = update;
      featured.replaceChildren(
        portrait(item ?? { id: "update", key: "update", kind: "updates", source: "Nubo", title: "", detail: "",
          at: Date.now(), read: false, important: true }, true),
        h("div", { class: "notice-feature-copy" },
          h("span", { text: t("Updates") }),
          h("strong", { text: t("Nubo {version} is out", { version: latest.version }) })),
        h("button", { class: "notice-feature-open", text: t("What's new"), onclick: () => {
          if (item) Notices.markRead(item.id);
          Updates.openPage();
        } }));
    } else featured.replaceChildren();
    featuredDrawn = featuredKey;
    for (const tab of tabs) tab.el.setAttribute("aria-pressed", String(tab.value === kind));
    unreadTab.setAttribute("aria-pressed", String(unread));
    const visible = Notices.items.filter((item) => (kind === "all" || item.kind === kind) &&
      (!unread || Notices.isUnread(item)) && !(latest && item.key === `update/${latest.version}`));
    let left = limit;
    const shown: Node[] = [];
    const nextRows = new Map<string, Row>();
    const nextGroups = new Map<string, Group>();
    const nextDays = new Map<string, HTMLElement>();
    let previousDay = "";
    const now = new Date();
    const today = now.toDateString();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString();
    for (const group of groupNotices(visible)) {
      if (left <= 0) break;
      const first = group[0];
      const date = new Date(first.at);
      const day = date.toDateString();
      if (day !== previousDay) {
        previousDay = day;
        const heading = dayHeading(day, day === today ? t("Today") : day === yesterday ? t("Yesterday") : dates().day.format(date));
        nextDays.set(day, heading);
        shown.push(heading);
      }
      const drawn = groupFor(group);
      nextGroups.set(group[group.length - 1].id, drawn);
      const entries = group.slice(0, left).map((item) => {
        const row = rows.get(item.id) ?? makeRow(item.id);
        row.update(item);
        nextRows.set(item.id, row);
        return row.el;
      });
      left -= entries.length;
      place(drawn.entries, entries);
      shown.push(drawn.el);
    }
    rows = nextRows; groups = nextGroups; days = nextDays;
    if (!visible.length) shown.push(empty);
    const scroll = list.scrollTop;
    place(list, shown);
    if (list.scrollTop !== scroll) list.scrollTop = scroll;
  }
  return { el, sync() {
    const key = JSON.stringify([Notices.revision, language(), State.pendingApproval?.requestId,
      State.isPinned, Updates.status.latest?.version, State.settings.pillColors, State.settings.pillOutfits,
      State.settings.notificationFilter,State.settings.notificationUnread]);
    if (drawn === key) return;
    drawn = key; render();
  } };
}
