// A plan of the chat, under the answer that wrote it: what it will do, the mails it will send
// (the ones that can't be sent in red), Send me a test, and Run, which starts a 5-second
// countdown before anything happens. Port of MailPlanCard (MailAgentViews.swift).
//
// The plan is prepared and run by Rust (src-tauri/src/mail): the PDF saved from Outlook and
// cut page by page, each page given to its recipient. Rust tells the card as it goes
// (`mail-plan` events).

import { h, clear } from "./dom";
import { onEvent } from "../core/bridge";
import { State } from "../core/state";
import { MAIL_BLUE, MailBridge, nameOf, ruleLine, senderName, type PlanRun, type PreparedMail } from "../core/mail";
import { t } from "../i18n/i18n";

const runs = new Map<string, PlanRun>();
const cards = new Map<string, Set<() => void>>();
/** The messages whose text is unfolded, "id/index": a redraw keeps them open. */
const unfolded = new Set<string>();

void onEvent<{ id: string; run: PlanRun }>("mail-plan", ({ id, run }) => {
  runs.set(id, run);
  cards.get(id)?.forEach((redraw) => redraw());
});

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function noteText(n: PlanRun["notes"][number]): string {
  switch (n.kind) {
    case "missing": return t("Message {0} is not in the list", { 0: n.value });
    case "noPdf": return t("No PDF found in that message");
    case "fileMissing": return t("File not found: {0}", { 0: n.value });
  }
}

/** The card of the chat message `id`, whose answer is `text`. */
export function mailPlanCard(id: string, summary: string, text: string): HTMLElement {
  // Its own class: .plan-card and its parts are the Claude plan card's (views/usage.ts).
  const el = h("div", { class: "mail-plan" });
  const redraw = () => draw(el, id, summary);
  if (!cards.has(id)) cards.set(id, new Set());
  cards.get(id)!.add(redraw);
  if (!runs.has(id)) {
    void MailBridge.planShow(id, text).then((run) => {
      if (run && !runs.has(id)) {
        runs.set(id, run);
        redraw();
      }
    });
  }
  redraw();
  return el;
}

function line(text: string): HTMLElement {
  return h("div", { class: "plan-line" }, h("span", { class: "plan-arrow", text: "→" }), h("span", { text }));
}

function button(text: string, primary: boolean, onclick: () => void): HTMLElement {
  return h("button", { class: primary ? "plan-btn primary" : "plan-btn", text, onclick });
}

/** An address the user never wrote in the chat: the AI took it from a mail or a file. */
function unfamiliar(address: string): boolean {
  const wanted = address.trim().toLowerCase();
  return !State.chatHistory.some((m) => m.role === "user" && m.content.toLowerCase().includes(wanted));
}

function addresses(label: string, list: string[]): HTMLElement {
  const el = h("div", { class: "plan-to" }, h("span", { class: "plan-label", text: `${label}: ` }));
  list.forEach((address, i) => {
    if (i > 0) el.append(h("span", { text: ", " }));
    el.append(h("span", { class: unfamiliar(address) ? "plan-address unfamiliar" : "plan-address", text: address }));
  });
  return el;
}

/** One mail, with everything that leaves: every recipient, the text and each attachment. */
function mailRow(id: string, index: number, m: PreparedMail, canPick: boolean): HTMLElement {
  const row = h("div", { class: m.problem ? "plan-row bad" : "plan-row" }, addresses(t("To"), m.to));
  if (m.cc.length > 0) row.append(addresses("Cc", m.cc));
  row.append(h("div", { class: "plan-subject", text: m.subject }));
  for (const path of m.attachments) row.append(h("div", { class: "plan-file", text: `📎 ${fileName(path)}` }));
  if (m.problem) {
    row.append(h("div", { class: "plan-problem", text: m.problem === "noPage" ? t("no page found")
      : m.problem === "ambiguousPage" ? t("Not sure which page is theirs. Open and choose:") : t("invalid address") }));
  }
  if (canPick) {
    for (const c of m.choices ?? []) {
      const page = t("Page {0}", { 0: c.page + 1 });
      row.append(h("div", { class: "plan-choice" },
        h("span", { class: "plan-excerpt", text: `${page} · ${c.excerpt || "…"}` }),
        button(t("Open"), false, () => void MailBridge.planOpenPage(id, index, c.page)),
        button(t("Use this page"), false, () => void MailBridge.planPickPage(id, index, c.page)),
      ));
    }
  }
  if (m.body) {
    const key = `${id}/${index}`;
    const body = h("div", { class: "plan-body", text: m.body });
    const toggle = h("button", { class: "plan-fold" });
    const show = () => {
      const open = unfolded.has(key);
      body.style.display = open ? "" : "none";
      toggle.textContent = `${open ? "▾" : "▸"} ${t("Message")}`;
      toggle.setAttribute("aria-expanded", String(open));
    };
    toggle.onclick = () => {
      if (!unfolded.delete(key)) unfolded.add(key);
      show();
    };
    show();
    row.append(toggle, body);
  }
  return row;
}

function draw(el: HTMLElement, id: string, summary: string) {
  const scrolled = el.querySelector(".plan-rows")?.scrollTop ?? 0;
  clear(el);
  const run = runs.get(id);
  el.append(h("div", { class: "plan-title" },
    h("i", { class: "plan-icon", text: "✉" }),
    h("b", { text: run?.summary || summary || t("Mail plan") }),
  ));
  if (!run) return;
  for (const s of run.sorts) el.append(line(t("{0}: {1} messages", { 0: ruleLine(s.action), 1: s.messages.length })));
  for (const [m] of run.replies) el.append(line(t("Reply draft to {0}", { 0: senderName(m) })));
  for (const [m, folder] of run.saves) el.append(line(t("Save the attachments of {0} in {1}", { 0: nameOf(senderName(m)), 1: folder })));
  if (run.mails.length > 0) {
    el.append(line(t("{0} mails to send", { 0: run.mails.filter((m) => !m.problem).length })));
    const rows = h("div", { class: "plan-rows" });
    const canPick = run.phase.kind === "ready" || run.phase.kind === "cancelled";
    run.mails.forEach((m, i) => rows.append(mailRow(id, i, m, canPick)));
    el.append(rows);
    // Every step of the countdown redraws the card: the reader keeps their place.
    rows.scrollTop = scrolled;
    if (run.mails.some((m) => [...m.to, ...m.cc].some(unfamiliar))) {
      el.append(h("div", { class: "plan-note", text: t("You didn't write the addresses in amber. Check them before you run this.") }));
    }
  }
  for (const n of run.notes) el.append(h("div", { class: "plan-note", text: noteText(n) }));

  const controls = h("div", { class: "plan-controls" });
  const p = run.phase;
  switch (p.kind) {
    case "preparing":
      controls.append(h("span", { class: "plan-status", text: t("Preparing…") }));
      break;
    case "ready":
    case "cancelled":
      if (run.stepCount > 0) controls.append(button(t("Run ({0})", { 0: run.stepCount }), true, () => void MailBridge.planStart(id)));
      if (run.mails.length > 0 && run.myAddress) controls.append(button(t("Send me a test"), false, () => void MailBridge.planTest(id)));
      if (p.kind === "cancelled") controls.append(h("span", { class: "plan-status", text: t("Cancelled") }));
      else if (run.testSentTo) controls.append(h("span", { class: "plan-status ok", text: t("Test sent to {0}", { 0: run.testSentTo }) }));
      break;
    case "countdown":
      controls.append(
        h("span", { class: "plan-status amber", text: t("Starting in {0} s", { 0: p.seconds }) }),
        button(t("Cancel"), false, () => void MailBridge.planCancel(id)),
      );
      break;
    case "running": {
      const bar = h("div", { class: "plan-bar" }, h("i", { style: `width:${Math.round((100 * p.done) / Math.max(1, p.total))}%;background:${MAIL_BLUE}` }));
      controls.append(bar, h("span", { class: "plan-status", text: `${p.done}/${p.total}` }),
        button(t("Cancel"), false, () => void MailBridge.planCancel(id)));
      break;
    }
    case "done":
      controls.append(h("span", { class: p.failed === 0 ? "plan-status ok" : "plan-status amber",
        text: (p.failed === 0 ? "✓ " : "⚠ ") + t("{0} done · {1} failed", { 0: p.ok, 1: p.failed }) }));
      break;
  }
  el.append(controls);
}
