// The mail plan card: everything that will leave is on it before Run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom } from "./fakedom.mjs";
installFakeDom();
const { emit, sent } = await import("./tauri.mjs");
const { State } = await import("../src/core/state.ts");
const { setLanguage } = await import("../src/i18n/i18n.ts");
const { mailPlanCard } = await import("../src/views/mailplan.ts");

const mail = (extra = {}) => ({ to: ["ana@cliente.com"], cc: [], subject: "Invoice", body: "", attachments: [], problem: null, choices: [], ...extra });
const run = (mails, phase = { kind: "ready" }) => ({ phase, summary: "Plan", sorts: [], replies: [], saves: [], notes: [], mails,
  testSentTo: null, myAddress: "me@x.com", stepCount: mails.length });
const click = (el, label) => {
  const b = el.find("button").find((x) => x.textContent.includes(label));
  assert.ok(b, label);
  if (b.onclick) b.onclick({});
  for (const fn of b.listeners.get("click") ?? []) fn({});
};
/** What can be read: nothing under display:none. */
const visible = (n) => n.nodeType === 3 ? n.data : n.style?.display === "none" ? "" : n.childNodes.length ? n.childNodes.map(visible).join(" ") : n.textContent;

test("copies, every attachment and the text can be read before Run", () => {
  setLanguage("en");
  State.chatHistory = [{ id: 1, role: "user", content: "Reply to Ana@cliente.com please" }];
  const el = mailPlanCard("m1", "Plan", "");
  const mails = [mail({ cc: ["other@evil.example"], body: "SECRET BODY", attachments: ["C:\\t\\contract.pdf", "C:\\t\\payroll.xlsx"] })];
  emit("mail-plan", { id: "m1", run: run(mails) });
  for (const s of ["ana@cliente.com", "other@evil.example", "contract.pdf", "payroll.xlsx"]) assert.ok(visible(el).includes(s), s);
  // The address the user never wrote stands out; the one they wrote does not.
  const odd = el.find("span").filter((s) => s.className.includes("unfamiliar")).map((s) => s.textContent);
  assert.deepEqual(odd, ["other@evil.example"]);
  assert.match(visible(el), /didn't write the addresses in amber/);

  assert.equal(visible(el).includes("SECRET BODY"), false);
  click(el, "Message");
  assert.ok(visible(el).includes("SECRET BODY"));
  // The countdown redraws the card each second: the text stays open.
  emit("mail-plan", { id: "m1", run: run(mails, { kind: "countdown", seconds: 4 }) });
  assert.ok(visible(el).includes("SECRET BODY"));
});

test("an uncertain page is offered to open and pick, and only before Run", () => {
  setLanguage("en");
  const el = mailPlanCard("m2", "Plan", "");
  const mails = [mail(), mail({ problem: "ambiguousPage", choices: [{ page: 0, excerpt: "Agencia Paris. Copia a Lyon" }] })];
  emit("mail-plan", { id: "m2", run: run(mails) });
  assert.match(visible(el), /Not sure which page is theirs/);
  assert.match(visible(el), /Page 1 · Agencia Paris\. Copia a Lyon/);
  click(el, "Open");
  click(el, "Use this page");
  assert.deepEqual(sent("mail_plan_open_page"), [{ id: "m2", index: 1, page: 0 }]);
  assert.deepEqual(sent("mail_plan_pick_page"), [{ id: "m2", index: 1, page: 0 }]);
  emit("mail-plan", { id: "m2", run: run(mails, { kind: "running", done: 0, total: 1 }) });
  assert.equal(el.find("button").some((b) => b.textContent === "Use this page"), false);
});
