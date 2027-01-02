import { lateralEdge } from "../core/dock";
// Island views — DOM ports of IslandViewContent.swift. Paddings, font sizes,
// colours and wording are copied from the Swift views so both platforms read
// identically.

import { h, svg, clear, dot, pressable } from "./dom";
import { ICONS } from "./icons";
import { Ticker } from "./ticker";
import { announce, spoken } from "./announce";
import { contextNearlyFull, sessionStats, statsText, type SessionStats } from "../core/session-stats";
import { Sessions } from "../island/sessions";
import { hasPendingReminders } from "../core/todos";
import { State, type AgentTask } from "../core/state";
import { washRGBA, type IslandViewName, type Wash } from "../core/layout";
import { createMiniBot, pruneMiniBots } from "../nubo/minibots";
import { buildPrompt } from "./chat";
import { buildUpload, buildUploading } from "./upload";
import { buildSnippets } from "./snippets";
import { buildTasks } from "./tasks";
import { buildAlarm } from "./alarm";
import { buildTutorial } from "./tutorial";
import { buildNotifications } from "./notifications";
import { Notices } from "../core/notifications";
import { alertShortcut } from "../island/alert-shortcut";
import { setLyricsBack } from "../core/lyrics";
import { renderIntegrationCard, type IntegrationCardHooks } from "./integrations";
import { highlightRow, listRows, openRow } from "./github";
import { pillDefinition, sessionSubtitle } from "../core/pills";
import {
  PlanCard, buildPlanPill, claudePillVisible, codexPillVisible, planCardOpen, refreshCodexPlanUsage,
} from "./usage";
import { buildDiffCard } from "./diff";
import { lastTextStep } from "../core/diff";
import { completionText } from "../core/agent-message";
import { approvalTimeLeft, formatTimeLeft, nextCountdownTick } from "../core/approval-clock";
import { Bridge } from "../core/bridge";
import { buildRecap } from "./recap";
import { buildWardrobe } from "./wardrobe";
import { buildUpdate } from "./update";
import { buildWhatsNew } from "./whatsnew";
import { buildLaunch } from "./launch";
import { buildSpotifyCard, buildSpotifyPill, type SpotifyPillHost } from "./spotify";
import { SPOTIFY_ID } from "../core/spotify";
import { buildWhatsAppCard } from "./whatsapp";
import { WHATSAPP_ID } from "../core/whatsapp";
import { MAIL_ID } from "../core/mail";
import { buildMailCard } from "./mail";
import type { Outfit, OutfitSelection } from "../nubo/wardrobe";
import { language, t, tl, type Msg } from "../i18n/i18n";
import type { ViewCommand } from "../island/shortcuts";
import { approvalKeys } from "../core/shortcuts";

export interface ViewActions {
  setPinned(on: boolean): void;
  setView(v: IslandViewName): void;
  /** "Cancel" on a dropped file: forgets it and goes back home. */
  collapse(): void;
  alarmResponding?(busy: boolean): void;
  /** Folds a waiting card to the compact island without answering it. */
  foldApproval(): void;
  setFocus(id: string): void;
  openTerminal(): void;
  /** The ↗ button: opens whatever the focused pill points at. */
  openTarget(): void;
  openUrl(url: string): void;
  decide(d: "allow" | "deny"): void;
  /** Answers the question Claude Code asked: question text → chosen label. */
  answer(answers: Record<string, string | string[]>): void;
  /** Hands the pending request back to the terminal. */
  answerInTerminal(): void;
  /** Takes down a card whose time ran out (it already moved to the terminal). */
  leaveExpired?(): void;
  toggleSound(): void;
  setVolume(v: number): void;
  setAutoClose(seconds: number): void;
  openSettingsWindow(): void;
  blip(): void;
  setWardrobePill(pillId: string): void;
  /** Wardrobe click: keeps the outfit ("auto" and "none" included). */
  chooseOutfit(selection: OutfitSelection): void;
  /** Wardrobe hover: shows an outfit on Nubo without keeping it; null ends it. */
  previewOutfit(outfit: Outfit | null): void;
  /** The island takes the keyboard (a text field in a card) or gives it back. */
  keyboard(on: boolean): void;
  /** Something is being typed in a card: the island stays open until it is sent or cleared. */
  holdOpen(on: boolean): void;
  /** A Claude Code session was started from the launch card: Nubo is pleased, the island folds. */
  launched(): void;
}

export interface ViewHost {
  el: HTMLElement;
  sync(): void;
  /** Opens the task editor with an empty reminder. */
  openNewTask?(): void;
  /** Called when the view becomes active, for views with a text field. */
  focus?(): void;
  /** Called every frame while the view is on screen. True = needs another frame. */
  tick?(nowMs: number): boolean | void;
  /** Ctrl+O / Ctrl+E while the view is on screen (island/shortcuts.ts). */
  command?(command: ViewCommand): void;
}

// ── Shared pieces ─────────────────────────────────────────────────────────────

function card(wash: Wash, ...children: (Node | string)[]): HTMLElement {
  const el = h("div", { class: wash ? "card wash" : "card" }, ...children);
  if (wash) el.style.setProperty("--wash", washRGBA(wash));
  return el;
}

function btn(
  label: string | Msg,
  kind: "primary" | "secondary",
  onClick: () => void,
): HTMLElement {
  return h("button", { class: `btn ${kind}`, onclick: onClick }, h("span", { text: label }));
}

/** AgentWho — coloured dot + task name + grey label. */
function agentWho(task: AgentTask | null, label: string): HTMLElement {
  const row = h("div", { class: "who-row" });
  if (task) {
    row.append(dot(task.color, 8), h("span", { class: "n", text: task.name }));
  }
  row.append(h("span", { text: label }));
  return row;
}

/** The same as agentWho, for a screen reader. */
const whoIs = (label: string) => [State.focusTask?.name, label].filter(Boolean).join(" ");

function stack(padLeft: number, padRight: number, ...children: Node[]): HTMLElement {
  const el = h("div", { class: "stack inset-stack" }, ...children);
  el.style.setProperty("--stack-left", `${padLeft}px`);
  el.style.setProperty("--stack-right", `${padRight}px`);
  return el;
}

// ── Header ────────────────────────────────────────────────────────────────────

export function buildHeader(actions: ViewActions): ViewHost {
  const tabHome = h("button", { class: "tab", title: tl("Overview"), onclick: () => go("overview") }, svg(ICONS.house, 17));
  const tabChat = h("button", { class: "tab", title: tl("Ask"), onclick: () => go("prompt") }, svg(ICONS.bubbleRound, 19));
  const tabDrop = h("button", { class: "tab", title: tl("Drop"), onclick: () => go("upload") }, svg(ICONS.plus, 16));
  // Quick texts: one click pastes where you were typing.
  const tabSnippets = h("button", { class: "tab", title: tl("Quick texts"), onclick: () => go("snippets") }, svg(ICONS.doc, 17));
  // Tasks and notes, with reminders.
  const tabTasks = h("button", { class: "tab", title: tl("Tasks and notes"), onclick: () => go("tasks") }, svg(ICONS.checklist, 17, { stroke: 1.8 }));
  // A new Claude Code session, in a project, from here (Mac: the terminal tab).
  const tabLaunch = h(
    "button",
    { class: "tab", title: tl("New Claude Code session"), onclick: () => go("launch") },
    svg(ICONS.terminal, 17, { stroke: 1.7 }),
  );

  // Keep the same SVG when selected and across state updates: replacing it
  // used a different, malformed filled path and would interrupt the spin.
  const gearIcon = svg(ICONS.gearLine, 18, { stroke: 1.6 });
  let gearSpin: Animation | null = null;
  const gearBtn = h("button", { class: "settings-button", title: tl("Settings"), onclick: () => {
    gearSpin?.cancel();
    gearSpin = gearIcon.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
      { duration: 1000, easing: "cubic-bezier(.22,.61,.36,1)" });
    go("settings");
  } }, gearIcon);
  const noticesBtn = h("button", { class: "notifications-button", title: tl("Notifications"),
    onclick: () => go("notifications") }, svg(ICONS.bell, 17, { stroke: 1.7 }), h("span", { class: "notice-dot" }));
  // Folds back to the compact island now, without waiting for the timer (the
  // Mac's ✕). A card waiting for an answer keeps the island open: no ✕ then.
  const closeBtn = h("button", { class: "close", title: tl("Close"), onclick: () => actions.collapse() }, svg(ICONS.xmark, 17));
  // Plan usage pills (off by default): before the gear, Claude first, as on the Mac.
  const claudePill = buildPlanPill(false);
  const codexPill = buildPlanPill(true);
  const planPills = h("div", { class: "plan-pills" }, claudePill.el, codexPill.el);
  let codexShown = false;

  function go(v: IslandViewName) {
    actions.blip();
    actions.setView(v);
  }

  const el = h(
    "div",
    { id: "header" },
    h("div", { class: "tabs" }, tabHome, tabChat, tabDrop, tabSnippets, tabTasks, tabLaunch),
    h("div", { class: "header-actions" }, planPills, gearBtn, noticesBtn, closeBtn),
  );
  const headerActions = el.lastElementChild as HTMLElement;

  return {
    el,
    sync() {
      const v = State.view;
      tabHome.classList.toggle("on", v === "overview" || v === "empty");
      tabChat.classList.toggle("on", v === "prompt");
      tabDrop.classList.toggle("on", v === "upload");
      tabSnippets.classList.toggle("on", v === "snippets");
      tabTasks.classList.toggle("on", v === "tasks");
      tabTasks.classList.toggle("task-reminder", hasPendingReminders());
      tabLaunch.classList.toggle("on", v === "launch");
      gearBtn.classList.toggle("on", v === "settings");
      noticesBtn.classList.toggle("on", v === "notifications");
      noticesBtn.classList.toggle("has-unread", Notices.unread > 0);
      noticesBtn.setAttribute("aria-label", t("Notifications") + (Notices.unread ? ` · ${Notices.unread}` : ""));
      closeBtn.style.display = State.pendingApproval ? "none" : "";
      syncPlanPills();
      el.style.opacity = v === "confused" ? "0" : "1";
    },
  };

  function syncPlanPills() {
    const claudeOn = claudePillVisible();
    const codexOn = codexPillVisible();
    claudePill.el.style.display = claudeOn ? "" : "none";
    codexPill.el.style.display = codexOn ? "" : "none";
    planPills.classList.toggle("on", claudeOn || codexOn);
    if (lateralEdge(State.settings.islandDock.edge)) {
      if (planPills.parentElement !== el) el.append(planPills);
    } else if (planPills.parentElement !== headerActions) {
      headerActions.prepend(planPills);
    }
    // Both pills: the right side tightens so it still clears the screen edge.
    headerActions.classList.toggle("both-plans", claudeOn && codexOn);
    if (claudeOn) claudePill.sync();
    if (codexOn) codexPill.sync();
    // Codex is asked when its pill comes into view (stale answers only).
    const shown = codexOn && State.mode === "expanded";
    if (shown && !codexShown) refreshCodexPlanUsage();
    codexShown = shown;
  }
}

// ── Overview ──────────────────────────────────────────────────────────────────

function buildOverview(actions: ViewActions): ViewHost {
  /** The diff open in the left card (a FileDiff id), as activeDiffId on macOS. */
  let activeDiffId: number | null = null;
  const closeDiff = () => {
    if (activeDiffId == null) return;
    activeDiffId = null;
    State.notify();
  };
  const ticker = new Ticker((diffId) => {
    actions.blip();
    activeDiffId = diffId;
    State.notify();
  });
  const who = h("div", { class: "who" });
  const stats = h("div", { class: "session-stats", hidden: true });
  const tickerBody = h("div", { class: "card-body" }, who, ticker.el, stats);
  const leftBody = h("div", { class: "left-body" });
  const jump = h(
    "button",
    { class: "icon-btn jump", title: tl("Open"), onclick: () => actions.openTarget() },
    svg(ICONS.arrowUpRight, 12),
  );
  const left = card(null, leftBody, jump);
  const pills = h("div", { class: "pills" });
  const right = card(null, pills);
  // Opened from a plan pill in the header: stands in for the left card.
  const plan = new PlanCard();
  let planTimer: number | null = null;
  // Spotify's card and pill are kept and updated in place: the progress bar
  // runs on, and a slider being dragged must not be rebuilt under the pointer.
  const spotifyCard = buildSpotifyCard();
  let spotifyPill: SpotifyPillHost | null = null;
  // WhatsApp's card too: its reply field keeps the draft and the keyboard while messages arrive.
  // Mail's card too (classic Outlook): the search field keeps its text and the keyboard.
  const mailCard = buildMailCard({ keyboard: (on) => actions.keyboard(on) });
  const whatsappCard = buildWhatsAppCard({
    openSettings: () => actions.openSettingsWindow(),
    keyboard: (on) => actions.keyboard(on),
    holdOpen: (on) => actions.holdOpen(on),
  });

  const el = h("div", { class: "view overview" },
    h("div", { class: "left" }, left),
    h("div", { class: "right" }, right),
  );

  let pillIds = "";
  let detailOpen = false;
  let lastFocus: string | null = null;
  let mode: "ticker" | "card" | "plan" | "diff" | "spotify" | "whatsapp" | "mail" | null = null;
  let cardKey = "";
  /** The list row highlighted at the last sync, to scroll only when it moves. */
  let shownSelection: number | null = null;

  // Leaving the overview or folding the island closes the diff, as on macOS.
  State.subscribe(() => {
    if (activeDiffId != null && (State.view !== "overview" || State.mode !== "expanded")) {
      activeDiffId = null;
    }
  });
  // Escape steps back out of the diff before it closes the island.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || activeDiffId == null || State.view !== "overview") return;
      e.stopImmediatePropagation();
      closeDiff();
    },
    true,
  );

  const hooks: IntegrationCardHooks = {
    get detailOpen() {
      return detailOpen;
    },
    openDetail() {
      detailOpen = true;
      cardKey = "";
      State.notify();
    },
    closeDetail() {
      detailOpen = false;
      cardKey = "";
      State.notify();
    },
    openSettings: () => actions.openSettingsWindow(),
  };

  /** The countdowns move every 30 s while a card is open, and only then. */
  function syncPlanTimer(open: boolean) {
    const stop = () => {
      if (planTimer != null) window.clearInterval(planTimer);
      planTimer = null;
    };
    if (!open) return stop();
    if (planTimer != null) return;
    planTimer = window.setInterval(() => {
      if (planCardOpen() && State.mode === "expanded") State.notify();
      else stop();
    }, 30_000);
  }

  return {
    el,
    tick(nowMs: number) {
      if (mode !== "ticker") return false;
      ticker.tick(nowMs);
      return ticker.animating;
    },
    command(command) {
      if (command === "openSelection") {
        // Ctrl+O: what a click on the highlighted row does.
        if (mode !== "card" || State.cardSelection == null) return;
        openRow(listRows(leftBody)[State.cardSelection]);
        return;
      }
      // Ctrl+E (⌘E, islandToggleDiff): closes the diff that is open, else
      // opens the focused pill's latest edit.
      if (activeDiffId != null) {
        closeDiff();
        return;
      }
      const task = State.focusTask;
      const diffs = task ? State.sessionDiffs.get(task.id) : undefined;
      const last = diffs?.[diffs.length - 1];
      if (last?.id == null) return;
      activeDiffId = last.id;
      State.notify();
    },
    sync() {
      const task = State.focusTask;
      if (task?.id !== lastFocus) {
        lastFocus = task?.id ?? null;
        detailOpen = false;
        activeDiffId = null;
        cardKey = "";
        mode = null;
      }

      // A workspace or agent pill with a live session keeps the ticker; every
      // other pill shows its own card, exactly like IntegrationCardView.
      const sessionActive = task != null && hasSessionTicker(task);

      const planOpen = planCardOpen();
      if (mode === "plan" && !planOpen) {
        mode = null;
        cardKey = "";
      }
      syncPlanTimer(planOpen);

      // A diff that has since been dropped (cap, expiry, session end) just closes.
      const diff = task && activeDiffId != null ? State.findDiff(task.id, activeDiffId) : null;
      if (!diff) activeDiffId = null;

      if (planOpen) {
        if (mode !== "plan") {
          clear(leftBody);
          leftBody.append(plan.el);
          mode = "plan";
        }
        plan.sync();
      } else if (task && diff) {
        const key = `diff~${task.id}~${diff.id}`;
        if (key !== cardKey) {
          cardKey = key;
          mode = "diff";
          clear(leftBody);
          leftBody.append(buildDiffCard(diff, {
            dismiss: () => {
              actions.blip();
              closeDiff();
            },
            open: (path) => void Bridge.openFileInVSCode(path),
          }));
        }
      } else if (task && sessionActive) {
        if (mode !== "ticker") {
          clear(leftBody);
          leftBody.append(tickerBody);
          mode = "ticker";
          cardKey = "";
        }
        clear(who);
        // The agent's name is already the pill's: the label says what kind of
        // pill it is, as on the Mac (PillDefinition.sessionSubtitle).
        who.append(
          dot(task.color, 7),
          h("span", { class: "name", text: task.name }),
          h("span", { class: "tool", text: t(sessionSubtitle(task.id)) }),
        );
        const atWork = Sessions.busyCount(task.id);
        if (atWork > 1) {
          who.append(h("span", { class: "at-work", text: String(atWork), title: t("{n} sessions working", { n: atWork }) }));
        }
        const helpers = task.state === "working" || task.state === "thinking" ? Sessions.subagentCount(task.id, task.sessionId) : 0;
        if (helpers > 0) {
          who.append(h("span", { class: "subagents", text: `+${helpers}`, title: t("{n} subagents working", { n: helpers }) }));
        }
        if (task.steps.length > 1) {
          who.append(h("span", {
            class: "count",
            text: `${Math.min(task.stepIndex + 1, task.steps.length)}/${task.steps.length}`,
          }));
        }
        ticker.sync(task);
        syncStats(stats, sessionStats(task.sessionId));
      } else if (task && task.id === SPOTIFY_ID) {
        // Its own card for every state: playing, idle, not installed.
        if (mode !== "spotify") {
          clear(leftBody);
          leftBody.append(spotifyCard.el);
          mode = "spotify";
          cardKey = "";
        }
        spotifyCard.sync();
      } else if (task && task.id === MAIL_ID) {
        if (mode !== "mail") {
          clear(leftBody);
          leftBody.append(mailCard.el);
          mode = "mail";
          cardKey = "";
        }
        mailCard.sync();
      } else if (task && task.id === WHATSAPP_ID) {
        // Its own card in every state: not linked, no message, conversations, one open.
        if (mode !== "whatsapp") {
          clear(leftBody);
          leftBody.append(whatsappCard.el);
          mode = "whatsapp";
          cardKey = "";
        }
        whatsappCard.sync();
      } else if (task) {
        const info = State.integrations[task.id];
        const key = [
          language(), task.id, task.color, detailOpen, task.state, task.steps.join("|"),
          info?.loaded, info?.error, info?.configured,
          JSON.stringify(info?.data ?? {}),
        ].join("~");
        if (key !== cardKey) {
          cardKey = key;
          mode = "card";
          clear(leftBody);
          leftBody.append(renderIntegrationCard(task, hooks));
        }
      }
      // Spotify's lyrics view takes the right card's room.
      el.classList.toggle("lyrics-wide", mode === "spotify" && spotifyCard.wide());
      el.dataset.avatar = String((mode === "card" && !detailOpen) || mode === "ticker" || mode === "plan" || mode === "spotify");
      el.dataset.detail = String(detailOpen || mode === "diff" || mode === "mail" || mode === "whatsapp");
      // Another pill, or the island closed: Spotify opens with the lyrics again.
      if (mode !== "spotify") setLyricsBack(false);

      jump.style.display = detailOpen || mode === "plan" || mode === "diff" ? "none" : "";

      // Ctrl+↓ Ctrl+↑ walk the open GitHub list (cardItemCount / cardSelection).
      const rows = mode === "card" ? listRows(leftBody) : [];
      State.cardItemCount = rows.length;
      if (State.cardSelection != null && State.cardSelection >= rows.length) State.cardSelection = null;
      highlightRow(rows, State.cardSelection, State.cardSelection !== shownSelection);
      shownSelection = State.cardSelection;

      const others = State.otherTasks.slice(0, 4);
      el.classList.toggle("no-other-pills", others.length === 0);
      const pillKey = others.map((t) => `${t.id}:${t.color}:${t.pillBadge ?? ""}`).join("|");
      if (pillKey !== pillIds) {
        pillIds = pillKey;
        // Picking a pill with the keyboard rebuilds them: the focus stays in its place.
        const focused = Array.from(pills.children).indexOf(document.activeElement as Element);
        clear(pills);
        spotifyPill = null;
        for (const t of others) {
          if (t.id === SPOTIFY_ID) {
            spotifyPill = buildSpotifyPill(t, () => actions.setFocus(t.id));
            pills.append(pressable(spotifyPill.el));
          } else {
            pills.append(buildPill(t, actions));
          }
        }
        pruneMiniBots();
        if (focused >= 0) (pills.children[focused] as HTMLElement | undefined)?.focus();
      }
      spotifyPill?.sync();
    },
  };
}

/** "$0.42 · Sonnet · context 68%", with whatever of it is known. */
function syncStats(el: HTMLElement, s: SessionStats | null) {
  const text = s ? statsText(s) : "";
  const full = contextNearlyFull(s);
  el.hidden = text === "";
  el.classList.toggle("full", full);
  if (el.textContent !== text) el.textContent = text;
  const title = full ? t("The context is almost full.") : s?.costUsd != null ? t("Cost estimated by Claude Code.") : "";
  if (el.title !== title) el.title = title;
}

/**
 * IntegrationCardView.agentSessionActive: a workspace tool or an agent — or
 * any other tagged agent — with something going on.
 */
export function hasSessionTicker(task: AgentTask): boolean {
  // A pill made for an agent's session (Gemini CLI, Codex… not declared) only
  // exists while that session does: it keeps the ticker from the first event.
  if (task.source === "agent" && !task.isIntegration) return true;
  const category = pillDefinition(task.id)?.category;
  const isSession = category === "workspace" || category === "agent" ||
    (category == null && task.id.startsWith("agent_"));
  return isSession && (task.state !== "idle" || task.steps.length > 0);
}

function buildPill(task: AgentTask, actions: ViewActions): HTMLElement {
  const label = task.id === "integration_claude" ? pillDefinition(task.id)!.name : task.name;
  const canvas = createMiniBot(task, 24);
  const pill = pressable(h(
    "div",
    { class: "pill", onclick: () => actions.setFocus(task.id) },
    canvas,
    h("span", { class: "lbl", text: label }),
  ));
  pill.style.borderColor = `${task.color}24`;
  pill.addEventListener("mouseenter", () => {
    pill.style.background = `${task.color}2e`;
    pill.style.borderColor = `${task.color}8c`;
    pill.style.boxShadow = `0 2px 10px ${task.color}59`;
    (pill.querySelector(".lbl") as HTMLElement).style.color = lighten(task.color, 0.3);
  });
  pill.addEventListener("mouseleave", () => {
    pill.style.background = "";
    pill.style.borderColor = `${task.color}24`;
    pill.style.boxShadow = "";
    (pill.querySelector(".lbl") as HTMLElement).style.color = "";
  });

  if (task.pillBadge) {
    const colors = { approval: "#F5A524", finished: "#22C55E", error: "#F4505E" } as const;
    const icons = { approval: ICONS.bang, finished: ICONS.check, error: ICONS.xmark } as const;
    const inner = h("i", { style: `background:${colors[task.pillBadge]}` }, svg(icons[task.pillBadge], 6, { stroke: task.pillBadge === "finished" ? 3 : 0 }));
    const badge = h("div", { class: "pill-badge" }, inner);
    badge.style.boxShadow = `0 0 4px ${colors[task.pillBadge]}99`;
    pill.append(badge);
  }
  return pill;
}

function lighten(hex: string, amount: number): string {
  const v = parseInt(hex.replace("#", ""), 16);
  const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) =>
    Math.min(255, Math.round(x + amount * 255)),
  );
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

// ── Empty ─────────────────────────────────────────────────────────────────────

function buildEmpty(actions: ViewActions): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 118px;flex-direction:row;align-items:center;gap:16px" },
    h(
      "div",
      { style: "display:flex;flex-direction:column;gap:5px" },
      h("div", { class: "title", text: tl("Nothing running right now.") }),
      h("div", { class: "sub", text: tl("Drop a file or window, or ask me anything.") }),
    ),
    h("div", { class: "grow" }),
    btn(tl("Ask Claude"), "primary", () => actions.setView("prompt")),
  );
  return { el: h("div", { class: "view" }, card(null, body)), sync() {} };
}

// ── Approval ──────────────────────────────────────────────────────────────────

/** How long a fresh permission card or question ignores clicks on its buttons. */
const CLICK_GUARD_MS = 600;

/**
 * The card pops up under a cursor that was busy with something else: a click
 * meant for the window underneath must not land on Allow, or on an answer that
 * can't be taken back. Clicks in the first moments after `shows` is given
 * something new are ignored.
 */
function clickGuard() {
  let shown: string | null = null;
  let shownAt = 0;
  return {
    shows(what: string | null) {
      if (what === shown) return;
      shown = what;
      shownAt = performance.now();
    },
    // Website demo decisions are simulated. Keep the guard on real approvals.
    accepts: () => import.meta.env?.NUBO_SIMULATOR === true
      || performance.now() - shownAt >= CLICK_GUARD_MS,
  };
}

/**
 * "0:25 left" beside who is asking, in the last seconds before the terminal
 * takes over (core/approval-clock.ts), also on a card the island keeps pinned.
 * Redraws itself each second while it counts.
 */
function countdown() {
  const el = h("span", { class: "time-left" });
  let timer: number | undefined;
  let forRequest: string | null = null;
  return {
    el,
    sync() {
      const request = State.pendingApproval;
      const now = performance.now();
      const left = request && !request.expired ? approvalTimeLeft(request.arrivedAt, now) : null;
      const text = left == null ? "" : t("{time} left", { time: formatTimeLeft(left) });
      if (el.textContent !== text) el.textContent = text;
      el.hidden = left == null;
      const next = request && !request.expired ? nextCountdownTick(request.arrivedAt, now) : null;
      if (forRequest === (request?.requestId ?? null) && timer != null && next != null) return;
      window.clearTimeout(timer);
      timer = undefined;
      forRequest = request?.requestId ?? null;
      if (next != null) timer = window.setTimeout(() => { timer = undefined; State.notify(); }, next + 20);
    },
  };
}

/**
 * The ⌃ in the corner of a waiting card: folds the island to its compact size
 * and leaves the request waiting — nothing is answered (Mac #290). Opening the
 * island again brings the card back.
 */
function foldButton(actions: ViewActions): HTMLElement {
  const button = h(
    "button",
    { class: "icon-btn", title: tl("Later — keep it waiting"), onclick: () => actions.foldApproval() },
    svg(ICONS.chevronUp, 8, { stroke: 2.4 }),
  );
  // Beside it, the user's own key for coming back (goToAlert), when it works.
  const keys = h("span", { class: "fold-keys" });
  return h("div", { class: "fold" }, keys, button);
}

/** Puts the key that brings the card back on the fold corner, or takes it off. */
function syncFoldKeys(fold: HTMLElement) {
  const keys = alertShortcut();
  const label = fold.querySelector(".fold-keys") as HTMLElement;
  const button = fold.querySelector(".icon-btn") as HTMLElement;
  const text = keys ? t("Back with {keys}", { keys }) : "";
  if (label.textContent !== text) label.textContent = text;
  label.hidden = !keys;
  const title = keys ? `${t("Later — keep it waiting")} · ${t("{keys} brings the card back", { keys })}` : t("Later — keep it waiting");
  if (button.title !== title) button.title = title;
}

export function buildApproval(actions: ViewActions): ViewHost {
  const who = h("div");
  // Focusable, so a long command can be scrolled from the keyboard too.
  const code = h("div", { class: "code command", tabindex: "0" });
  const row = h("div", { class: "actions" });
  const fold = foldButton(actions);
  const el = h("div", { class: "view" },
    card("amber", stack(116, 16, who, code, row), fold));
  let rowKey = "";
  const guard = clickGuard();
  let shownFor: string | null = null;
  // The next request can take over between two frames: the text on the card must
  // be that of the request being answered.
  const acceptingClicks = () => guard.accepts() && (State.pendingApproval?.requestId ?? null) === shownFor;
  // Y and N (island/shortcuts.ts) come through `command` and wait like a click:
  // a key pressed as the card pops up must never grant a permission.
  const guarded = (d: "allow" | "deny") => () => {
    if (!acceptingClicks()) return;
    actions.decide(d);
  };
  /** The letter that answers from the keyboard, shown on its button. */
  const keyed = (button: HTMLElement, key: string) => {
    button.setAttribute("aria-keyshortcuts", key);
    button.append(h("kbd", { class: "btn-key", text: key, "aria-hidden": "true" }));
    return button;
  };
  const inTerminal = () => {
    if (!acceptingClicks()) return;
    actions.answerInTerminal();
  };
  const clock = countdown();
  return {
    el,
    sync() {
      shownFor = State.pendingApproval?.requestId ?? null;
      guard.shows(shownFor);
      clear(who);
      const expired = State.pendingApproval?.expired === true;
      clock.sync();
      const asking = agentWho(State.focusTask, expired ? t("is waiting in the terminal") : t("needs permission"));
      if (!expired) asking.append(clock.el);
      who.append(asking);
      // The whole point of approving here rather than in the terminal: this line
      // is the command, the file path or the URL being authorised, not just the
      // name of the tool asking.
      const command = State.pendingApproval?.command || State.pendingApproval?.tool || "…";
      if (shownFor) announce(`approval/${shownFor}`, `${whoIs(t("needs permission"))}: ${spoken(command)}`);
      syncFoldKeys(fold);
      if (code.textContent !== command) {
        code.textContent = command;
        code.title = command;
        code.scrollTop = 0;
      }
      // Its time ran out: the terminal asks now. The way there, and why, in
      // place of the buttons that could no longer answer.
      if (expired) {
        if (rowKey === "expired") return;
        rowKey = "expired";
        clear(row);
        row.append(
          btn(openSessionLabel(State.focusTask), "primary", () => {
            actions.openTerminal();
            actions.leaveExpired?.();
          }),
          h("div", { class: "sub", text: tl("Moved to the terminal.") }),
        );
        return;
      }
      // Two buttons, built once per kind of card. Rebuilding them between a
      // mouse-down and a mouse-up would swallow the click. "Always" is gone until
      // the remembered-rules list exists to back it. Antigravity waits on the card:
      // a third button hands the command back to its own prompt in the terminal,
      // where its "Always allow" lives (as on the Mac).
      const agy = State.pendingApproval?.pillId === "agent_antigravity";
      const cut = State.pendingApproval?.commandCut === true;
      const keys = approvalKeys(language());
      const key = `${cut ? "cut" : agy ? "agy" : "built"}/${keys.allow}${keys.deny}`;
      if (rowKey === key) return;
      rowKey = key;
      clear(row);
      // The end of this one never reached the island: no Allow for text nobody can read.
      if (cut) {
        row.append(
          keyed(btn(tl("Deny"), "secondary", guarded("deny")), keys.deny),
          btn(tl("Reply in terminal"), "primary", inTerminal),
          h("div", { class: "sub", text: tl("Too long to show in full here.") }),
        );
        return;
      }
      row.append(
        keyed(btn(tl("Deny"), "secondary", guarded("deny")), keys.deny),
        keyed(btn(tl("Allow"), "primary", guarded("allow")), keys.allow),
      );
      if (agy) row.append(btn(tl("Reply in terminal"), "secondary", inTerminal));
    },
    command(command) {
      // Only what a button on the card offers: no Allow for a command cut short.
      if (command === "deny") guarded("deny")();
      else if (command === "allow" && State.pendingApproval?.commandCut !== true) guarded("allow")();
    },
  };
}

// ── Question ──────────────────────────────────────────────────────────────────

export function buildQuestion(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title question-text" });
  const row = h("div", { class: "actions options" });
  const fold = foldButton(actions);
  const clock = countdown();
  const el = h("div", { class: "view" }, card("cyan", stack(116, 16, who, title, row), fold));

  // Where we are in the request on screen: which question, what is answered so
  // far, and what is ticked in a pick-several question.
  let requestId = "";
  let index = 0;
  let answers: Record<string, string | string[]> = {};
  let picked = new Set<string>();
  // The buttons are only rebuilt when what they show changes: rebuilding them
  // between a mouse-down and a mouse-up would swallow the click.
  let rowKey = "";
  // Counted from each question, not only the first: a double click on an option
  // must not answer the next one too.
  const guard = clickGuard();
  const guarded = (act: () => void) => () => {
    if (guard.accepts() && State.pendingApproval?.requestId === requestId) act();
  };

  const next = (question: string, answer: string | string[], total: number) => {
    answers[question] = answer;
    picked = new Set();
    index += 1;
    if (index >= total) actions.answer(answers);
    else State.notify();
  };

  return {
    el,
    sync() {
      const questions = State.pendingApproval?.questions;
      title.classList.toggle("codex-input-question", !questions && !!State.focusTask?.inputQuestion);
      clear(who);
      // Only a request that is waiting can be folded away and come back.
      fold.style.display = State.pendingApproval ? "" : "none";
      if (State.pendingApproval) syncFoldKeys(fold);

      // A question that arrived as a notification has nothing to pick from.
      if (!questions) {
        clock.sync();
        who.append(agentWho(State.focusTask, t("is asking a question")));
        const task = State.focusTask;
        if (task?.inputQuestion) {
          title.textContent = task.inputQuestion.message;
          title.title = title.textContent;
          announce(`question/${task.id}/${task.inputQuestion.id}`, `${whoIs(t("is asking a question"))}: ${spoken(title.textContent)}`);
          const passiveKey = `passive/${task.id}`;
          if (rowKey !== passiveKey) {
            rowKey = passiveKey;
            clear(row);
            row.append(btn(task.id === "agent_codex" ? tl("Open Codex") : tl("Open the chat"), "primary", () => actions.openTerminal()),
              btn(tl("OK"), "secondary", () => actions.collapse()));
            row.append(h("div", { class: "sub", text: tl("Answer in the source app or terminal.") }));
          }
          return;
        }
        title.textContent = (task && lastTextStep(task.steps)) ?? t("Claude needs an answer.");
        title.title = title.textContent;
        if (rowKey !== "terminal") {
          rowKey = "terminal";
          clear(row);
          row.append(h("div", { class: "sub", text: tl("Answer it in your terminal.") }));
        }
        return;
      }

      if (State.pendingApproval!.requestId !== requestId) {
        requestId = State.pendingApproval!.requestId;
        index = 0;
        answers = {};
        picked = new Set();
      }
      guard.shows(`${requestId}:${index}`);
      const q = questions[Math.min(index, questions.length - 1)];
      const asking = questions.length > 1
        ? t("is asking ({index} of {total})", { index: index + 1, total: questions.length })
        : t("is asking");
      clock.sync();
      const askingRow = agentWho(State.focusTask, asking);
      askingRow.append(clock.el);
      who.append(askingRow);
      title.textContent = q.question;
      title.title = q.question;
      announce(`question/${requestId}/${index}`,
        `${whoIs(asking)}: ${spoken(q.question)} ${q.options.map((option) => option.label).join(", ")}`);

      const key = `${requestId}:${index}:${[...picked].join("|")}`;
      if (rowKey === key) return;
      rowKey = key;
      clear(row);
      for (const option of q.options) {
        const on = picked.has(option.label);
        const button = btn(option.label, on ? "primary" : "secondary", guarded(() => {
          if (!q.multiSelect) {
            next(q.question, option.label, questions.length);
            return;
          }
          if (on) picked.delete(option.label);
          else picked.add(option.label);
          State.notify();
        }));
        if (option.description) button.title = option.description;
        row.append(button);
      }
      if (q.multiSelect) {
        const done = btn(tl("Done"), "primary", guarded(() => {
          if (picked.size > 0) next(q.question, [...picked], questions.length);
        }));
        if (picked.size === 0) done.classList.add("off");
        row.append(done);
      }
      row.append(
        h("button", {
          class: "link-btn",
          style: "color:#8e939c",
          text: tl("Answer in terminal"),
          onclick: guarded(() => actions.answerInTerminal()),
        }),
      );
    },
  };
}

// ── Error ─────────────────────────────────────────────────────────────────────

/** Where an agent's session is opened: its own app, or the terminal. */
function openSessionLabel(task: AgentTask | null): string {
  return task?.id === "agent_codex" ? t("Open Codex")
    : task?.id === "agent_claude-desktop" ? t("Open Claude")
    : task?.id === "agent_antigravity" ? t("Open the chat") : t("Open terminal");
}

export function buildError(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title" });
  const detail = h("div", { class: "detail" });
  // A service's error is looked at in the service, an agent's in its session.
  const openLabel = h("span");
  const open = h("button", {
    class: "btn primary",
    onclick: () => {
      if (State.focusTask?.source === "n8n") actions.openTarget();
      else actions.openTerminal();
    },
  }, openLabel);
  const row = h("div", { class: "actions" }, open, btn(tl("OK"), "secondary", () => actions.collapse()));
  const el = h("div", { class: "view" }, card("red", stack(116, 16, who, title, detail, row)));
  return {
    el,
    sync() {
      const task = State.focusTask;
      clear(who);
      // agentWho already shows an agent's name: its label is just the kind.
      const whoLabel = task?.source === "n8n" ? "n8n" : task?.source === "agent" ? t("Agent") : "Claude Code";
      who.append(agentWho(task, whoLabel));
      title.textContent = task?.source === "n8n" ? t("Workflow stopped.") : t("Session stopped on an error.");
      detail.textContent = (task && lastTextStep(task.steps)) ?? t("No detail available.");
      detail.title = detail.textContent;
      const label = task?.id === "integration_n8n" ? t("Open in n8n")
        : task?.source === "n8n" ? t("Open") : openSessionLabel(task);
      if (openLabel.textContent !== label) openLabel.textContent = label;
    },
  };
}

// ── Finished ──────────────────────────────────────────────────────────────────

function buildFinished(actions: ViewActions): ViewHost {
  const who = h("div");
  const title = h("div", { class: "title one-line" });
  const open = btn(tl("Open terminal"), "primary", () => actions.openTerminal());
  const row = h("div", { class: "actions" },
    open,
    btn(tl("OK"), "secondary", () => actions.collapse()),
  );
  const el = h("div", { class: "view" }, card("green", stack(116, 16, who, title, row)));
  return {
    el,
    sync() {
      clear(who);
      const agent = State.focusTask?.source === "agent";
      who.append(agentWho(State.focusTask, agent ? t("finished") : t("Claude Code finished")));
      // The final message, else the last step that is not a diff (FinishedView).
      const task = State.focusTask;
      title.textContent = completionText(task, task?.finalLine);
      title.title = title.textContent;
      // Sessions from the Claude desktop app live there, not in a terminal.
      const label = openSessionLabel(task);
      const span = open.firstElementChild as HTMLElement;
      if (span.textContent !== label) span.textContent = label;
    },
  };
}

// ── Confused ──────────────────────────────────────────────────────────────────

function buildConfused(): ViewHost {
  const body = stack(
    128, 18,
    h("div", { class: "title", text: tl("Too many hits at once.") }),
    h("div", { class: "sub", text: tl("Give me a sec — back to work in three seconds.") }),
  );
  return { el: h("div", { class: "view" }, card("pink", body)), sync() {} };
}

// ── Note ──────────────────────────────────────────────────────────────────────

export function buildNote(): ViewHost {
  const title = h("div", { class: "title" });
  const choices = h("div", { class: "session-window-choices" });
  const el = h("div", { class: "view" }, card(null, stack(98, 18, title, choices)));
  let current: typeof State.sessionWindowPicker = null;
  return {
    el,
    sync() {
      title.textContent = State.noteMessage ?? "";
      title.classList.toggle("session-window-title", !!State.sessionWindowPicker);
      if (current === State.sessionWindowPicker) return;
      current = State.sessionWindowPicker;
      clear(choices);
      if (!current) return;
      const picker = current;
      let busy = false;
      const choose = async (id: string | null) => {
        if (busy) return;
        busy = true;
        try { await picker.choose(id); } finally { busy = false; }
      };
      for (const item of picker.choices) {
        choices.append(btn(item.label, "secondary", () => void choose(item.id)));
      }
      choices.append(btn(tl("Cancel"), "secondary", () => void choose(null)));
    },
  };
}

// ── In-island settings ────────────────────────────────────────────────────────

function buildSettings(actions: ViewActions): ViewHost {
  const soundSwitch = h("button", { class: "switch", onclick: () => actions.toggleSound() });
  const volume = h("input", {
    type: "range", min: "0", max: "0.2", step: "0.005",
    oninput: (e: Event) => actions.setVolume(Number((e.target as HTMLInputElement).value)),
  }) as HTMLInputElement;
  const autoLabel = h("span", {});
  const showAutoClose = (seconds: number) => {
    autoLabel.textContent = t("Auto-close · {seconds}s", { seconds });
  };
  const autoClose = h("input", {
    class: "auto-close-range", type: "range", min: "1", max: "120", step: "1",
    "aria-label": tl("Auto-close"),
    oninput: () => showAutoClose(Number(autoClose.value)),
    onchange: () => actions.setAutoClose(Number(autoClose.value)),
  });
  const claudeBadge = h("span", { class: "status-badge" });
  const apiBadge = h("span", { class: "status-badge" });

  const rows = h(
    "div",
    { class: "settings-rows" },
    h("div", { class: "settings-row" }, soundSwitch, h("span", { text: tl("Sound") }), volume),
    h(
      "div",
      { class: "settings-row" },
      svg(ICONS.timer, 12),
      autoLabel,
      autoClose,
    ),
    h(
      "div",
      { class: "settings-row", style: "gap:14px" },
      claudeBadge,
      apiBadge,
      h("div", { class: "grow" }),
      h("button", {
        class: "link-btn",
        style: "color:#8e939c;font-size:11.5px",
        text: tl("Settings…"),
        onclick: () => actions.openSettingsWindow(),
      }),
    ),
  );

  const el = h("div", { class: "view" },
    card(null, h("div", { class: "stack", style: "padding:14px 16px 14px 84px" }, rows)));

  return {
    el,
    sync() {
      const s = State.settings;
      soundSwitch.classList.toggle("on", s.soundEnabled);
      volume.value = String(s.soundVolume);
      volume.style.opacity = s.soundEnabled ? "1" : "0.4";
      if (document.activeElement !== autoClose) autoClose.value = String(s.autoCloseInterval);
      showAutoClose(Number(autoClose.value));
      clear(claudeBadge);
      claudeBadge.append(
        dot(s.hooksInstalled ? "#22C55E" : "#F4505E", 6),
        h("span", { text: "Claude Code" }),
      );
      clear(apiBadge);
      apiBadge.append(dot("#F4505E", 6), h("span", { text: "API" }));
    },
  };
}

// ── Placeholders filled in later stages ───────────────────────────────────────

function buildPlaceholder(title: Msg, sub: string): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 118px" },
    h("div", { class: "title", text: title }),
    h("div", { class: "sub", text: sub }),
  );
  return { el: h("div", { class: "view" }, card(null, body)), sync() {} };
}

// ── Registry ──────────────────────────────────────────────────────────────────

export function buildViews(
  actions: ViewActions,
  onChatHeightChange: () => void,
): Map<IslandViewName, ViewHost> {
  const map = new Map<IslandViewName, ViewHost>();
  map.set("overview", buildOverview(actions));
  map.set("empty", buildEmpty(actions));
  map.set("approval", buildApproval(actions));
  map.set("question", buildQuestion(actions));
  map.set("error", buildError(actions));
  map.set("finished", buildFinished(actions));
  map.set("confused", buildConfused());
  map.set("note", buildNote());
  map.set("settings", buildSettings(actions));
  map.set("prompt", buildPrompt(onChatHeightChange));
  map.set("upload", buildUpload(actions));
  map.set("uploading", buildUploading());
  map.set("recap", buildRecap(actions));
  map.set("wardrobe", buildWardrobe(actions));
  map.set("update", buildUpdate());
  map.set("whatsNew", buildWhatsNew());
  map.set("tutorial", buildTutorial(State.os === "windows"));
  map.set("launch", buildLaunch(actions));
  map.set("snippets", buildSnippets(actions));
  map.set("tasks", buildTasks(actions));
  map.set("alarm", buildAlarm(actions));
  map.set("notifications", buildNotifications(actions));
  // Not in the Windows v1: sending a file by email, window attach + web result.
  map.set("mail", buildPlaceholder(tl("Sending by email isn't in this version."), ""));
  map.set("searching", buildPlaceholder(tl("Claude is searching…"), ""));
  map.set("result", buildPlaceholder(tl("Result"), ""));
  for (const name of ["approval", "question", "error", "finished", "confused", "note", "recap", "update", "whatsNew"] as const) {
    map.get(name)?.el.classList.add("alert-card");
  }
  return map;
}
