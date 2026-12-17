import { Notices, type Notice, type NoticeKind } from "../core/notifications";
import { Bridge } from "../core/bridge";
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
import { language, t } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";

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
  const panel = h("section", { class: "notice-panel" },
    h("div", { class: "notice-heading" }, title, count, h("div", { class: "grow" }), featured, markAll, pin, clearRead),
    filters, list);
  const el = h("div", { class: "view notifications-view" }, panel);

  function saveFilters(category: NoticeKind | "all", onlyUnread: boolean) {
    State.settings = {...State.settings,notificationFilter:category,notificationUnread:onlyUnread};
    void Bridge.saveSettings(State.settings);
    selected=null;list.scrollTop=0;render();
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
    if (item.target) { actions.setView(item.target); return; }
    if (item.pill && State.tasks.some((task) => task.id === item.pill)) {
      actions.setFocus(item.pill); actions.setView("overview");
    }
  }
  function canOpen(item: Notice) {
    return item.target === "approval" ? !!item.request && State.pendingApproval?.requestId === item.request :
      !!item.target || !!(item.pill && State.tasks.some((task) => task.id === item.pill));
  }
  const categories = () => [
    ["all", t("All"), ICONS.layers], ["agents", t("Agents"), ICONS.terminal],
    ["reminders", t("Reminders"), ICONS.bell], ["updates", t("Updates"), ICONS.arrowClockwise],
    ["integrations", t("Integrations"), ICONS.link], ["nubo", "Nubo", ICONS.cloud],
  ] as const;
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
    if (latest) {
      const item = Notices.items.find((entry) => entry.key === `update/${latest.version}`);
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
    const tabs = categories().map(([value, label, icon]) =>
      h("button", { class: "notice-filter", "aria-pressed": String(value === kind), onclick: () => {
        saveFilters(value,unread);
      } }, svg(icon, 12, { stroke: 1.6 }), label));
    tabs.push(h("button", { class: "notice-filter notice-toggle", "aria-pressed": String(unread),
      onclick: () => saveFilters(kind,!unread) },
      svg(ICONS.envelope, 12, { stroke: 1.6 }), t("Unread")));
    filters.replaceChildren(...tabs);
    const visible = Notices.items.filter((item) => (kind === "all" || item.kind === kind) &&
      (!unread || Notices.isUnread(item)) && !(latest && item.key === `update/${latest.version}`));
    const rows: HTMLElement[] = [];
    let previousDay = "";
    const now = new Date();
    const today = now.toDateString();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString();
    for (const group of groupNotices(visible)) {
      const first = group[0];
      const date = new Date(first.at);
      const day = date.toDateString();
      if (day !== previousDay) {
        previousDay = day;
        rows.push(h("div", { class: "notice-day", text: day === today ? t("Today") : day === yesterday ? t("Yesterday")
          : date.toLocaleDateString(language(), { day: "numeric", month: "short" }) }));
      }
      const who = identity(first);
      const entries = h("div", { class: "notice-entries" });
      const container = h("article", { class: `notice-group notice-${first.kind}`, role: "listitem",
        style: `--notice-color:${who.color}` }, portrait(first), entries);
      for (const item of group) {
        const expanded = selected === item.id;
        const titleLine = h("span", { class: "notice-title-line" }, h("strong", { text: item.title }),
          item.kind === "reminders" ? h("span", { class: "notice-time-up", text: t("Time's up") }) : null);
        const summary = h("button", { class: "notice-summary", "aria-expanded": String(expanded), onclick: () => {
          selected = expanded ? null : item.id; Notices.markRead(item.id); render();
        } }, h("span", { class: "notice-copy" }, titleLine,
          !expanded && item.detail ? h("span", { class: "notice-preview", text: item.detail }) : null),
        h("span", { class: "notice-meta" },
          h("time", { text: new Date(item.at).toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" }),
            title: new Date(item.at).toLocaleString(language()) }),
          h("i", { class: "notice-unread-dot", hidden: !Notices.isUnread(item), "aria-hidden": "true" })));
        const row = h("div", { class: `notice-row${Notices.isUnread(item) ? " unread" : ""}` }, summary);
        if (expanded) {
          const buttons = h("div", { class: "notice-row-actions" });
          if (canOpen(item)) buttons.append(h("button", { class: "notice-action", text: t("Open"), onclick: () => open(item) }));
          buttons.append(h("button", { class: "notice-action", text: t("Delete"), onclick: () => {
            Notices.remove(item.id); render();
          } }));
          row.append(h("div", { class: "notice-details" }, h("p", { text: item.detail }), buttons));
        }
        entries.append(row);
      }
      rows.push(container);
    }
    if (!visible.length) rows.push(h("div", { class: "notice-empty" }, svg(ICONS.bell, 25, { stroke: 1.4 }),
      h("p", { text: t("No notifications") })));
    const scroll = list.scrollTop;
    list.replaceChildren(...rows); list.scrollTop = scroll;
  }
  return { el, sync() {
    const key = JSON.stringify([Notices.revision, language(), State.pendingApproval?.requestId,
      State.isPinned, Updates.status.latest?.version, State.settings.pillColors, State.settings.pillOutfits,
      State.settings.notificationFilter,State.settings.notificationUnread]);
    if (drawn === key) return;
    drawn = key; render();
  } };
}
