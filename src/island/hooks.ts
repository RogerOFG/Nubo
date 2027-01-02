import { enqueueAlert, enqueueRequest, occupied, requestMustWait, reserveAlert } from "./alert-queue";
import { Sessions, type AgentSession } from "./sessions";
import { hasPendingReminders } from "../core/todos";
import { projectWindows } from "../core/session-target";
// Hook events from Claude Code and every other agent → island state.
// Port of HookServer.processEvent / processPermissionRequest from the macOS app.
// Difference from macOS: no terminal filter. On Windows the hook fires from any
// terminal (Windows Terminal, VS Code, PowerShell…) and all of them are handled.
// The relay has already mapped every agent's events and fields onto Claude
// Code's (hook/src/normalize.rs), so one handler serves them all.

import { Bridge, IS_TAURI, onEvent } from "../core/bridge";
import { buildFileDiff, fileName, makeDiffStep, toOneLine } from "../core/diff";
import { Sound } from "../core/sound";
import { State, type ApprovalInfo, type AskedQuestion } from "../core/state";
import { pillDefinition } from "../core/pills";
import { agentColor, agentName, takesCard, validateAgent } from "./agents";
import { alertNeedsResponse, RESPONSE_ALERT_SECONDS } from "./fsm";
import type { Island } from "./island";
import { parseClaudePlan, restorePlanUsage } from "../core/plan";
import { forgetSessionStats, noteSessionStats } from "../core/session-stats";
import { setClaudePlanUsage, storedClaudePlanUsage } from "../views/usage";
import { N_, t } from "../i18n/i18n";
import { Launch } from "../core/launch";
import { SPOTIFY_ID } from "../core/spotify";
import { Notices } from "../core/notifications";
import { EXPIRED_CARD_MS } from "../core/approval-clock";
import { completionText } from "../core/agent-message";
import { answeredQuestionIds, isCodexQuestion, questionText } from "../core/agent-question";

const completionKeys = new Map<string, string>();
let observedQuestionSequence = 0;
function completionKey(agent: string, session: string, turn?: string) {
  if (!session && !turn) return `finished/${agent}/unknown/${crypto.randomUUID()}`;
  const slot = `${agent}/${session}`;
  let key = turn ? `finished/${slot}/turn/${turn}` : completionKeys.get(slot);
  if (!key) key = `finished/${slot}/${crypto.randomUUID()}`;
  completionKeys.delete(slot);
  completionKeys.set(slot, key);
  if (completionKeys.size > 256) completionKeys.delete(completionKeys.keys().next().value!);
  return key;
}

const CLAUDE_ID = "integration_claude";
const CURSOR_ID = "agent_cursor";
/** Stop runs before other hooks have had their chance to continue the turn. */
const CODEX_STOP_SETTLE_MS = 2_000;
const CODEX_WORK_EVENTS = new Set([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
  "PostToolUseFailure", "PermissionRequest", "SubagentStart",
]);
let codexStop: { timer: number; sessionId: string; turnId?: string } | null = null;

function cancelCodexStop() {
  if (!codexStop) return;
  window.clearTimeout(codexStop.timer);
  codexStop = null;
}

/** Most requests waiting at once, the one on the card included (Mac ApprovalQueue.maxPending). */
const MAX_PENDING = 5;

/**
 * Each request gives up on its own clock: 110 s after it arrived, whether it
 * is on the card or still in line, it goes (the relay has stopped waiting by
 * then). Checked by id, so it can never take down a request that came later.
 */
function armRequestTimeout(island: Island, requestId: string) {
  window.setTimeout(() => {
    if (State.pendingApproval?.requestId === requestId) expirePendingCard(island);
    else for (const gone of dropQueued((x) => x.requestId === requestId)) movedToTerminal(gone);
  }, 110_000);
}

/**
 * A request nobody answered in time: Claude Code asks in the terminal now. Its
 * notice says so, unread, and opens the terminal; its pill stays amber until
 * the agent carries on (the next hook event sets its state).
 */
function movedToTerminal(request: ApprovalInfo) {
  const key = `request/${request.requestId}`;
  const notice = Notices.items.find((item) => item.key === key);
  // Taken out and added again: now, unread, at the top of the list.
  if (notice) Notices.remove(notice.id);
  Notices.add({ key, kind: "agents",
    source: notice?.source ?? State.tasks.find((task) => task.id === request.pillId)?.name ?? request.pillId,
    title: t("Pending in the terminal"), detail: notice?.detail ?? request.tool,
    important: true, pill: request.pillId, target: "terminal" });
}

/** Keeps the pill of a request that moved to the terminal amber, as a waiting one. */
function keepWaiting(request: ApprovalInfo) {
  if (State.pendingApproval?.pillId === request.pillId) return;
  State.updateTask(request.pillId, request.questions ? "question" : "approval");
}

/**
 * The card on screen ran out of time. An open permission card says so for a
 * few seconds, with the way to the terminal; anything else goes at once.
 */
function expirePendingCard(island: Island) {
  const request = State.pendingApproval;
  if (!request) return;
  movedToTerminal(request);
  const onScreen = State.mode === "expanded" && State.view === "approval" && !request.questions;
  if (!onScreen || State.approvalQueue.length > 0) {
    dropPendingCard(island);
    keepWaiting(request);
    return;
  }
  State.pendingApproval = { ...request, expired: true };
  State.notify();
  window.setTimeout(() => leaveExpiredCard(island, request.requestId), EXPIRED_CARD_MS);
}

/** The "moved to the terminal" card goes: seen, opened, or its few seconds are up. */
export function leaveExpiredCard(island: Island, requestId?: string): void {
  const request = State.pendingApproval;
  if (!request?.expired || (requestId && request.requestId !== requestId)) return;
  dropPendingCard(island);
  keepWaiting(request);
}

/** Takes requests out of the line (their relay is released by the caller or gone). */
function dropQueued(match: (x: ApprovalInfo) => boolean): ApprovalInfo[] {
  const gone = State.approvalQueue.filter(match);
  if (gone.length === 0) return gone;
  State.approvalQueue = State.approvalQueue.filter((x) => !match(x));
  for (const pill of new Set(gone.map((x) => x.pillId))) {
    if (!State.approvalQueue.some((x) => x.pillId === pill)) State.setPillBadge(pill, null);
  }
  State.notify();
  return gone;
}

/** Takes the approval or question card down and gives the island back. */
export function dropPendingCard(island: Island): void {
  if (!State.pendingApproval) return;
  const resume = State.endApproval();
  if (State.pendingApproval) {
    // The next request in line takes the card, the way a new one comes up.
    const view = State.pendingApproval.questions ? "question" : "approval";
    Sound.play(view);
    island.alert(view);
    State.notify();
    return;
  }
  island.dropPin();
  if (State.view === "approval" || State.view === "question") {
    island.setView(resume ?? State.defaultView());
  }
  State.notify();
}

/** The return to idle that Stop arms, per pill, so the next turn can cancel it. */
const stopTimers = new Map<string, number>();

function cancelStopTimer(id: string): boolean {
  const timer = stopTimers.get(id);
  if (timer == null) return false;
  window.clearTimeout(timer);
  stopTimers.delete(id);
  return true;
}

/** The pill that was focused before another pill's alert borrowed the front. */
let focusBeforeAlert: string | null = null;
let alertPill: string | null = null;

function showsAlert(pill: string, focused: boolean, forcePill = false): boolean {
  if (State.pendingApproval) return false;
  if (State.mode === "expanded" && State.view === "alarm") return false;
  if (State.mode === "expanded" && alertNeedsResponse(State.view)) return false;
  if (State.mode === "expanded" && State.view === "notifications") return false;
  if (focused) return true;
  if (!forcePill && !State.settings.alertsFromAllPills) return false;
  if (State.mode === "expanded" && !["overview", "finished", "error", "empty"].includes(State.view)) {
    return false;
  }
  if (focusBeforeAlert == null) focusBeforeAlert = State.focusId;
  alertPill = pill;
  State.setFocus(pill);
  return true;
}

export function restoreAlertFocus(): void {
  if (!focusBeforeAlert) return;
  const prev = focusBeforeAlert;
  const borrowed = alertPill;
  focusBeforeAlert = null;
  alertPill = null;
  if (
    !State.pendingApproval &&
    State.focusId === borrowed &&
    borrowed !== prev &&
    State.tasks.some((t) => t.id === prev)
  ) {
    State.setFocus(prev);
  }
}

/** Events after which a pending permission request of the same session is moot. */
const TURN_OVER = new Set(["Stop", "StopFailure", "UserPromptSubmit", "SessionEnd", "Interrupt"]);

/**
 * True when `name` (from `agentId`'s session) shows the pending card was
 * settled somewhere else: the turn is over (interrupted, a new prompt, the
 * session ended), or the very tool call it asked about has run, so it was
 * allowed in the terminal or the Claude app. A tool result of another call (a
 * subagent working alongside) does not count. The relay hanging up is the
 * fastest sign of all; it arrives as `approval-expired`.
 */
export function settledElsewhere(
  pending: ApprovalInfo,
  name: string,
  agentId: string,
  sessionId: string,
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
  toolCallId?: string,
): boolean {
  if (pending.pillId !== agentId || pending.sessionId !== sessionId) return false;
  if (TURN_OVER.has(name)) return true;
  if (name !== "PostToolUse" && name !== "PostToolUseFailure") return false;
  if (pending.toolCallId && toolCallId) return pending.toolCallId === toolCallId;
  const t = tool ?? "Tool";
  return t === pending.tool && approvalTarget(t, input ?? {}) === pending.command;
}

/**
 * A prompt as the session's step line. Claude Code also submits text the
 * user never typed (a background task's `<task-notification>`, system
 * reminders, slash-command echoes): those show as their summary or command,
 * or not at all, never as raw tags.
 */
export function promptStep(raw: string): string | null {
  const tag = (name: string) => raw.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
  if (raw.includes("<task-notification>")) return tag("summary") ?? null;
  const command = tag("command-name");
  if (command) return command;
  const text = raw
    .replace(/<(system-reminder|local-command-\w+)>[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 60) : null;
}

interface HookPayload {
  hook_event_name?: string;
  request_id?: string;
  session_id?: string;
  turn_id?: string;
  transcript_path?: string;
  cwd?: string;
  message?: string;
  /** UserPromptSubmit carries `prompt`; `message` belongs to Notification/Stop. */
  prompt?: string;
  /** Stop: the turn's final answer (Markdown) — Claude Code's, Hermes's, Codex's. */
  last_assistant_message?: string;
  tool_name?: string;
  tool_use_id?: string;
  call_id?: string;
  toolCall?: { id?: string };
  tool_input?: Record<string, unknown>;
  /** Set by the relay when an edit was too big to forward whole (> 256 KB). */
  nubo_diff_truncated?: boolean;
  /** Set by the relay when the text a permission card shows was too long to forward whole. */
  nubo_command_cut?: boolean;
  /** Optional agent tag: lowercase, digits and hyphens, ≤ 24 chars. */
  nubo_agent?: string;
  /** "agy_pre_tool": an Antigravity command Nubo may show on the card (agents.ts). */
  nubo_kind?: string;
  /** Hermes: where the session runs (telegram, discord…; "cli" in a terminal). */
  platform?: string;
  /** "cursor" when Claude Code runs in Cursor's terminal (set by the relay). */
  term_editor?: string;
  /** StatusLine (the plan usage relay): Claude Code's 5-hour and weekly limits. */
  rate_limits?: unknown;
  /** SubagentStart / SubagentStop: "Explore", "general-purpose"…; "" for Claude Code's own helpers. */
  agent_type?: string;
  /** SessionStart: "startup", "resume", "clear" or "compact". */
  source?: string;
}

/** Where a session starts from, as the log writes it: only words Claude Code uses. */
const SESSION_SOURCES = new Set(["startup", "resume", "clear", "compact"]);
function sessionSource(source: unknown): string {
  return typeof source !== "string" ? "none" : SESSION_SOURCES.has(source) ? source : "other";
}

const PROJECT_ALIASES: Record<string, string> = {};

function aliasProjectName(name: string): string {
  return PROJECT_ALIASES[name.toLowerCase()] ?? name;
}

function lastPathComponent(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("\\"), cleaned.lastIndexOf("/"));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

/**
 * localizedStep() — same labels as the macOS app, in English and shown in the
 * interface language (src/i18n) when the step is recorded.
 */
const TOOL_LABELS: Record<string, string> = {
  Bash: N_("Runs"),
  Read: N_("Reads"),
  Write: N_("Writes"),
  Edit: N_("Edits"),
  Glob: N_("Searches"),
  Grep: N_("Searches"),
  WebSearch: N_("Searches the web"),
  WebFetch: N_("Fetches"),
  TodoWrite: N_("Tasks"),
  Task: N_("Agent"),
  LS: N_("Lists"),
  MultiEdit: N_("Edits"),
  NotebookEdit: N_("Notebook"),
  PowerShell: N_("Runs"),
  // Antigravity's tools (#298).
  run_command: N_("Runs"),
  view_file: N_("Reads"),
  write_to_file: N_("Writes"),
  replace_file_content: N_("Edits"),
  read_url_content: N_("Fetches"),
  search_web: N_("Searches the web"),
  ask_question: N_("Needs input"),
};

function stepLabel(tool: string, input: Record<string, unknown>): string {
  const labelTool = tool === "ask_question" || tool.endsWith(":ask_question") ? "ask_question" : tool;
  const label = TOOL_LABELS[labelTool] ? t(TOOL_LABELS[labelTool]) : tool;
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : null);
  const cmd = str("command");
  if (cmd) return `${label} · ${cmd.slice(0, 40)}`;
  const path = str("path");
  if (path) return `${label} · ${lastPathComponent(path)}`;
  const file = str("file_path");
  if (file) return `${label} · ${lastPathComponent(file)}`;
  const query = str("query");
  if (query) return `${label} · ${query.slice(0, 40)}`;
  if (
    (tool === "ask_question" || tool.endsWith(":ask_question")) &&
    Array.isArray(input.questions) &&
    input.questions.length > 0
  ) {
    const firstQ = input.questions[0];
    if (typeof firstQ === "object" && firstQ !== null && typeof (firstQ as Record<string, unknown>).question === "string") {
      const q = ((firstQ as Record<string, unknown>).question as string).trim();
      if (q) return `${label} · ${q.slice(0, 40)}`;
    }
  }
  return label;
}

/**
 * What the Allow button actually authorises. Approving "Write" tells you nothing
 * — approving `Write · C:\…\.env` tells you everything, and the difference is
 * the whole point of approving from the island rather than blind.
 *
 * Ordered by how specific the field is, so an unfamiliar tool still shows
 * whatever identifying string it carries instead of falling back to its name.
 */
// Same list and order as shown_field in hook/src/main.rs.
const APPROVAL_FIELDS = [
  "command", // Bash, PowerShell
  "file_path", // Write, Edit, MultiEdit, NotebookEdit
  "path", // Read, LS
  "url", // WebFetch
  "query", // WebSearch
  "pattern", // Glob, Grep
  "prompt", // Task
] as const;

function approvalTarget(tool: string, input: Record<string, unknown>): string {
  for (const field of APPROVAL_FIELDS) {
    const value = input[field];
    if (typeof value === "string" && value.trim()) {
      return `${tool} · ${value.trim()}`;
    }
  }
  return tool;
}

/**
 * The questions of an AskUserQuestion call, if the island can show all of them
 * as options to pick from. Anything it cannot is left to the terminal.
 */
function askedQuestions(tool: string, input: Record<string, unknown>): AskedQuestion[] | null {
  if (tool !== "AskUserQuestion" || !Array.isArray(input.questions)) return null;
  const out: AskedQuestion[] = [];
  for (const raw of input.questions as Record<string, unknown>[]) {
    const question = typeof raw?.question === "string" ? raw.question : "";
    const options = (Array.isArray(raw?.options) ? (raw.options as Record<string, unknown>[]) : [])
      .filter((o) => typeof o?.label === "string" && o.label)
      .map((o) => ({
        label: o.label as string,
        description: typeof o.description === "string" ? o.description : "",
      }));
    // A question cut short by the relay would be answered under the wrong text.
    if (!question || question.endsWith("…") || options.length < 2) return null;
    out.push({ question, options, multiSelect: raw.multiSelect === true });
  }
  return out.length > 0 ? out : null;
}

/** The Claude Code session's pill, named after its project for the session. */
function upsert(id: string, projectName: string, cwd: string, sessionId: string) {
  const t = State.upsertWorkspacePill(id, projectName, cwd);
  if (t && sessionId) t.sessionId = sessionId;
}

/** The session is over: the pill goes back as it was, or away if it was only there for it. */
function clearSession(id: string) {
  const t = State.tasks.find((x) => x.id === id);
  if (!t) return;
  if (!State.isKept(id)) {
    State.removeTask(id);
    return;
  }
  t.state = "idle";
  t.steps = [];
  t.stepIndex = 0;
  delete t.stepSeq;
  t.name = pillDefinition(id)?.name ?? t.name;
  t.pillBadge = null;
  t.sessionId = null;
  t.finalLine = null;
}

/** A request on the pill's card outranks what its other sessions do. */
function heldByRequest(id: string, sessionId: string): boolean {
  const req = State.pendingApproval;
  return !!sessionId && req?.pillId === id && req.sessionId !== sessionId;
}

/** The pill goes back to a session that is still at work. */
function showSession(s: AgentSession) {
  const task = State.tasks.find((x) => x.id === s.agent);
  if (!task) return;
  if (task.sessionId !== s.id) {
    task.sessionId = s.id || null;
    delete task.sessionTurnId;
    if (s.cwd) {
      task.sessionCwd = s.cwd;
      // An agent's pill keeps the agent's name.
      if (task.source === "claudeCode" || s.agent === CURSOR_ID) task.name = s.name;
    }
  }
  if (State.pendingApproval?.pillId === s.agent) return;
  if (task.finalLine != null && s.step) State.appendStep(s.agent, s.step);
  task.finalLine = null;
  State.updateTask(s.agent, s.state);
}

/**
 * A turn that never said it was over: the terminal was closed by force, or the
 * answer interrupted. The pill stops claiming work nobody is doing.
 */
function sessionWentQuiet(s: AgentSession, hadTools = false) {
  // The transcript watcher still follows this Codex turn: long, not dead.
  if (s.agent === "agent_codex" && watchedCodexTurn?.session === s.id) {
    Sessions.work(s, "working");
    return;
  }
  // How many turns only the timer closed (no Stop came): the agent's ID, no more.
  void Bridge.event("agents", "ok", "turn_closed_by_silence", { agent: s.agent, tool_running: hadTools });
  const task = State.tasks.find((x) => x.id === s.agent);
  if (!task || (task.state !== "thinking" && task.state !== "working")) return;
  const other = Sessions.otherBusy(s.agent, s.id);
  if (other) {
    if ((task.sessionId ?? "") === s.id) showSession(other);
    return;
  }
  clearSession(s.agent);
  State.notify();
}

/** The final message stays on the card until the next turn starts. */
function clearFinalLine(id: string) {
  const t = State.tasks.find((x) => x.id === id);
  if (t) t.finalLine = null;
}

/**
 * PostToolUse of Edit / MultiEdit / Write → a diff stored for the pill and a
 * ticker step with its +N −M counts. Nothing is kept for a pill that does not
 * exist, so a stray event cannot grow memory. An edit the relay had to cut
 * would give wrong counts: the PreToolUse step ("Edits · file") stands alone.
 * After the turn's final message (`step` false) only the diff is kept.
 */
function recordDiff(agentId: string, payload: HookPayload, step = true) {
  if (payload.nubo_diff_truncated) return;
  if (!State.tasks.some((t) => t.id === agentId)) return;
  const diff = buildFileDiff(payload.tool_name ?? "", payload.tool_input ?? {});
  if (!diff) return;
  const id = State.appendSessionDiff(agentId, diff);
  if (step) State.appendStep(agentId, makeDiffStep(fileName(diff.path), diff.added, diff.removed, id));
}

export function registerHookHandlers(island: Island) {
  // The last plan numbers seen survive a restart, as on the Mac.
  State.planUsage ??= restorePlanUsage(storedClaudePlanUsage());
  Sessions.onQuiet(sessionWentQuiet);
  void onEvent<HookPayload>("hook", (payload) => handleHook(island, payload));
  // The relay stopped waiting without a decision and the terminal has taken
  // over: a card still up for that request would be lying (#857).
  void onEvent<string>("approval-expired", (requestId) => {
    dropQueued((x) => x.requestId === requestId);
    if (State.pendingApproval?.requestId !== requestId) return;
    dropPendingCard(island);
  });
}

let completedCodexTurn: { session: string; turn: string } | null = null;
let watchedCodexTurn: { session: string; turn: string; timer: number; finishedChecks?: number } | null = null;

function stopWatchingCodexTurn() {
  if (!watchedCodexTurn) return;
  window.clearTimeout(watchedCodexTurn.timer);
  watchedCodexTurn = null;
}

function watchCodexTurn(island: Island, payload: HookPayload) {
  const { session_id: session, turn_id: turn, transcript_path: path } = payload;
  if (!session || !turn) return;
  if (watchedCodexTurn?.session === session && watchedCodexTurn.turn === turn) return;
  stopWatchingCodexTurn();
  let checks = 0;
  const watch: NonNullable<typeof watchedCodexTurn> = { session, turn, timer: 0 };
  watchedCodexTurn = watch;
  const isCurrent = () => {
    const task = State.tasks.find((entry) => entry.id === "agent_codex");
    return watchedCodexTurn === watch && !State.paused && task?.sessionId === session
      && task.sessionTurnId === turn && (["thinking", "working", "approval", "question"].includes(task.state) || !!task.inputQuestion
        || (watch.finishedChecks != null && watch.finishedChecks < 2));
  };
  const check = async () => {
    if (isCurrent()) {
      const result = await Bridge.codexTurnResult(path ?? "", session, turn);
      if (isCurrent() && result) {
        if (result.event === "UserInput") {
          handleHook(island, { ...payload, hook_event_name: "UserInputRequest", tool_use_id: result.call_id, message: result.message }, true);
        } else {
          handleHook(island, { ...payload, hook_event_name: result.event, last_assistant_message: result.message }, true);
          if (result.event === "Stop") completedCodexTurn = { session, turn };
          return;
        }
      }
      if (isCurrent() && ++checks < 450) {
        if (watch.finishedChecks != null) watch.finishedChecks++;
        watch.timer = window.setTimeout(check, 4000);
        return;
      }
    }
    if (watchedCodexTurn === watch) stopWatchingCodexTurn();
  };
  watch.timer = window.setTimeout(check, 4000);
}

function handleHook(island: Island, payload: HookPayload, settledCodexStop = false) {
  // Numbers from the status line relay, the plan's and the session's own: keep
  // the latest, nothing else (no reveal, no sound), paused or not.
  if (payload.hook_event_name === "StatusLine") {
    const usage = parseClaudePlan(payload.rate_limits);
    if (usage) setClaudePlanUsage(usage);
    if (noteSessionStats(payload.session_id, payload as Record<string, unknown>)
      && State.tasks.some((task) => task.sessionId === payload.session_id)) State.notify();
    return;
  }

  if (State.paused) {
    // Silence here used to cost Claude Code nearly two minutes: the relay waited
    // for a decision from an island that had already decided not to look. Say so,
    // and the terminal takes the question immediately.
    if (payload.request_id) void Bridge.approvalDecline(payload.request_id, "paused");
    return;
  }

  const name = payload.hook_event_name ?? "";
  const cwd = payload.cwd ?? "";
  const raw = lastPathComponent(cwd);
  const projectName = aliasProjectName(raw || "Session");

  // Route to the right pill. Valid nubo_agent → dynamic "agent_<name>" pill.
  // "claude" is reserved; absent or invalid → Claude Code's own pill: Cursor's
  // when it runs in Cursor's terminal (Mac #120), VS Code's otherwise.
  const validAgent = validateAgent(payload.nubo_agent);
  const workspaceId = payload.term_editor === "cursor" ? CURSOR_ID : CLAUDE_ID;
  const agentId = validAgent ? `agent_${validAgent}` : workspaceId;
  const isExternalAgent = validAgent !== null;
  const sessionId = payload.session_id ?? "";
  projectWindows.observe(agentId, sessionId, cwd);
  const isCodex = validAgent === "codex";
  if (name === "UserPromptSubmit" || name === "PreToolUse") completionKeys.delete(`${agentId}/${sessionId}`);
  // Release unsupported permission hooks before they can affect session state.
  // This includes Codex sessions with an older copy of Nubo's hook loaded.
  if (name === "PermissionRequest" && !takesCard(validAgent, payload.nubo_kind)) {
    if (payload.request_id) void Bridge.approvalDecline(payload.request_id, "unsupported");
    return;
  }
  if (isCodex) {
    const current = State.tasks.find((task) => task.id === agentId);
    const differentSession = !!(sessionId && current?.sessionId && current.sessionId !== sessionId);
    const differentTurn = !differentSession && payload.turn_id && current?.sessionTurnId
      && current.sessionTurnId !== payload.turn_id;
    const working = current && ["working", "thinking", "approval", "question"].includes(current.state);
    // A session opening is not evidence that the current turn resumed. Codex
    // can open a short-lived background session immediately after Stop.
    if (name === "SessionStart" && (working || current?.state === "finished")) return;
    if (codexStop && differentSession && CODEX_WORK_EVENTS.has(name)) {
      if (payload.request_id) void Bridge.approvalDecline(payload.request_id, "codex_stale");
      return;
    }
    // The session can close before the pending response card is shown.
    if (name === "SessionEnd" && (codexStop || current?.state === "finished")) return;
    const alreadyConfirmed = payload.turn_id && completedCodexTurn?.session === sessionId
      && completedCodexTurn.turn === payload.turn_id;
    if (alreadyConfirmed && (name === "Stop" || CODEX_WORK_EVENTS.has(name))) {
      if (payload.request_id) void Bridge.approvalDecline(payload.request_id, "codex_stale");
      return;
    }
    if (TURN_OVER.has(name) && name !== "UserPromptSubmit") {
      if ((differentSession && (working || name !== "Stop")) || differentTurn) return;
      if (codexStop && codexStop.sessionId === sessionId &&
          (!payload.turn_id || !codexStop.turnId || codexStop.turnId === payload.turn_id)) {
        cancelCodexStop();
      }
      if (name === "Stop" && !settledCodexStop) {
        cancelCodexStop();
        const timer = window.setTimeout(() => {
          codexStop = null;
          handleHook(island, payload, true);
        }, CODEX_STOP_SETTLE_MS);
        codexStop = { timer, sessionId, turnId: payload.turn_id };
        return;
      }
      if (name === "Stop" && watchedCodexTurn?.session === sessionId && watchedCodexTurn.turn === payload.turn_id) {
        // Async questions can be accepted just before Stop, before the first
        // four-second poll. Keep a short final observation window.
        watchedCodexTurn.finishedChecks = 0;
      } else stopWatchingCodexTurn();
    } else if (CODEX_WORK_EVENTS.has(name)) {
      // A delayed tool result from an earlier turn can't undo the current turn.
      if (differentTurn && working && name !== "UserPromptSubmit") return;
      cancelCodexStop();
    }
  }

  /** Alerts force the island open; work events only reveal the compact island. */
  const surface = (view: Parameters<Island["alert"]>[0], isAlert: boolean, noticeId?: string) => {
    if (State.mode === "expanded") {
      if (isAlert) island.setView(view);
    } else if (isAlert) {
      island.alert(view);
    } else if (State.mode === "hidden") {
      island.reveal();
    }
    if (isAlert) Notices.present(view, agentId, State.pendingApproval?.requestId, noticeId);
  };

  /** Ensure the agent pill exists (no-op for Claude Code). */
  const ensurePill = () => {
    if (isExternalAgent) {
      State.upsertExternalAgent(agentId, agentName(validAgent!), agentColor(validAgent!));
      const t = State.tasks.find((x) => x.id === agentId);
      if (t && cwd) t.sessionCwd = cwd;
      if (t && sessionId) {
        if (t.sessionId !== sessionId) delete t.sessionTurnId;
        t.sessionId = sessionId;
      }
      if (t && isCodex && payload.turn_id) {
        t.sessionTurnId = payload.turn_id;
        if (CODEX_WORK_EVENTS.has(name)) watchCodexTurn(island, payload);
      }
    } else {
      upsert(agentId, projectName, cwd, sessionId);
    }
  };

  const inputQuestion = (id: string, message: string) => {
    if (!id || !message) return;
    ensurePill();
    const key = `question/${agentId}/${sessionId}/${id}`;
    const task = State.tasks.find((entry) => entry.id === agentId);
    if (!task || task.inputQuestion?.id === id) return;
    const previous = Notices.items.find((item) => item.key === key);
    task.inputQuestion = { id, message, acknowledged: previous?.read ?? false, sessionId };
    if (previous?.read) return;
    State.updateTask(agentId, "question");
    const notice = previous ?? Notices.add({ key, kind: "agents", source: agentName(validAgent ?? "claude"),
      title: t("Question"), detail: message, important: true, pill: agentId,
      request: `${isCodex ? "codex-question" : `agent-question/${agentId}`}/${id}`, view: "question" });
    Sound.play("question");
    if (occupied()) State.setPillBadge(agentId, "approval");
    enqueueAlert(() => {
      if (task.inputQuestion?.id !== id || task.inputQuestion.acknowledged || !State.tasks.includes(task)) return;
      if (showsAlert(agentId, State.focusId === agentId, true)) surface("question", true, notice.id);
    });
  };

  const resolveQuestion = (id: string) => {
    Notices.acknowledgeRequest(`${isCodex ? "codex-question" : `agent-question/${agentId}`}/${id}`);
    const task = State.tasks.find((entry) => entry.id === agentId);
    if (task?.inputQuestion?.id !== id) return;
    delete task.inputQuestion;
    if (task.state === "question") State.updateTask(agentId, "working");
    if (State.view === "question" && State.focusId === agentId && !State.pendingApproval) island.setView("overview");
  };

  /**
   * Called where a handler is about to replace `finished` with a newer state:
   * the timer Stop armed would otherwise put the pill back to idle over it. The
   * badge that timer was going to clear goes now.
   */
  const supersedeStop = () => {
    if (cancelStopTimer(agentId)) State.setPillBadge(agentId, null);
    if (isCodex && !State.completionCard && State.mode === "expanded" && State.view === "finished" && State.focusId === agentId) {
      island.setView("overview");
    }
  };

  // Clear resolved requests from the queue before dismissing the visible card,
  // so a permission answered elsewhere cannot be promoted to the front.
  const toolCallId = payload.tool_use_id || payload.toolCall?.id;
  const settled = (approval: ApprovalInfo) => settledElsewhere(
    approval, name, agentId, sessionId, payload.tool_name, payload.tool_input, toolCallId,
  );
  for (const approval of dropQueued(settled)) {
    if (name === "PostToolUse" || name === "PostToolUseFailure") Notices.acknowledgeRequest(approval.requestId);
    if (approval.requestId) void Bridge.approvalDecline(approval.requestId, "settled");
  }

  // The turn that asked for a permission is over — answered in the terminal,
  // interrupted, or a new prompt — so the card would be lying. It goes, and the
  // relay is released without a decision. Same rule as the Mac.
  const pending = State.pendingApproval;
  if (pending && settled(pending)) {
    if (name === "PostToolUse" || name === "PostToolUseFailure") Notices.acknowledgeRequest(pending.requestId);
    if (pending.requestId) void Bridge.approvalDecline(pending.requestId, "settled");
    dropPendingCard(island);
  }

  const toolKey = toolCallId || payload.call_id || payload.tool_name || "Tool";
  const wasOver = Sessions.get(agentId, sessionId)?.busy === false;
  // A result that arrives after Stop, of a call made before it, is not new work.
  // Without a session ID there is no telling whose it is.
  const lateResult = !isCodex && !!sessionId && wasOver &&
    (name === "PostToolUse" || name === "PostToolUseFailure") &&
    Sessions.get(agentId, sessionId)!.tools.has(toolKey);
  if (name === "SessionEnd") {
    Sessions.remove(agentId, sessionId);
    forgetSessionStats(sessionId);
  }
  else if (name) {
    const session = Sessions.seen(agentId, sessionId, projectName, cwd);
    switch (name) {
      case "UserPromptSubmit":
        Sessions.work(session, "thinking");
        session.step = promptStep(payload.prompt ?? payload.message ?? "");
        break;
      case "PreToolUse":
        Sessions.work(session, "working");
        Sessions.toolStarted(session, toolKey);
        session.step = stepLabel(payload.tool_name ?? "Tool", payload.tool_input ?? {});
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        if (!lateResult) Sessions.work(session, "working");
        Sessions.toolEnded(session, toolKey);
        break;
      case "PermissionRequest":
        Sessions.work(session, "working");
        break;
      case "SubagentStart":
        if (isCodex) Sessions.work(session, "working");
        Sessions.subagentStarted(session);
        break;
      case "SubagentStop":
        // Claude Code's own helpers stop with an empty type and never start.
        // The log counts the real ones: the rest of "hook SubagentStop" are helpers.
        if (payload.agent_type !== "") {
          Sessions.subagentEnded(session);
          void Bridge.event("agents", "ok", "subagent_stop", { type: "real", agent: agentId });
        }
        break;
      case "SessionStart":
        // A resumed or compacted session is not a new one: the log says which.
        void Bridge.event("agents", "ok", "session_start", { source: sessionSource(payload.source), agent: agentId });
        break;
      case "Stop":
      case "StopFailure":
      case "Interrupt":
        Sessions.close(session);
        break;
    }
  }
  /** Another session of this agent that is still at work. An event without a session speaks for the agent. */
  const otherBusy = () => sessionId ? Sessions.otherBusy(agentId, sessionId) : null;
  /** The pill shows this session's state, unless another one's request is on the card. */
  const showState = (state: Parameters<typeof State.updateTask>[1]) => {
    if (!heldByRequest(agentId, sessionId)) State.updateTask(agentId, state);
  };

  // Read after the card above is dropped: its pill may have handed the front
  // back to the pill you were on.
  const focused = State.focusId === agentId;

  // Each Claude Code session teaches the launch card a project (Mac: SessionLauncher.remember).
  if ((name === "SessionStart" || name === "UserPromptSubmit") && !payload.nubo_agent && cwd) Launch.remember(cwd);

  switch (name) {
    case "SessionStart":
      ensurePill();
      clearFinalLine(agentId);
      // Hermes through its gateway says where the session comes from.
      if (validAgent === "hermes" && payload.platform && payload.platform !== "cli") {
        State.appendStep(agentId, payload.platform.charAt(0).toUpperCase() + payload.platform.slice(1));
      }
      surface("overview", false);
      Sound.play("work");
      break;

    case "UserPromptSubmit": {
      if (isCodex) for (const id of answeredQuestionIds(payload.prompt ?? "")) resolveQuestion(id);
      {
        const previous = State.tasks.find((entry) => entry.id === agentId);
        // A new user turn supersedes the old overlay. Without an explicit
        // answer its historical notice stays unread rather than pretending it was answered.
        if (previous?.inputQuestion) {
          delete previous.inputQuestion;
          if (State.view === "question" && State.focusId === agentId && !State.pendingApproval) island.setView("overview");
        }
      }
      ensurePill();
      supersedeStop();
      clearFinalLine(agentId);
      showState("thinking");
      // The field is `prompt`; reading `message` meant this step was always blank.
      const asked = promptStep(payload.prompt ?? payload.message ?? "");
      if (asked) State.appendStep(agentId, asked);
      if (State.focusTask?.id === SPOTIFY_ID && !island.isLyricsPinned && !occupied()) {
        State.setFocus(agentId);
      }
      // A new turn: the finished card would show the prompt as if it were the answer.
      if (!State.completionCard && State.mode === "expanded" && State.view === "finished" && State.focusId === agentId) island.setView("overview");
      surface("overview", false);
      break;
    }

    case "PreToolUse": {
      ensurePill();
      supersedeStop();
      clearFinalLine(agentId);
      const tool = payload.tool_name ?? "Tool";
      if (isCodex && isCodexQuestion(tool)) {
        // Async tools return before the user answers. Wait for the app's
        // accepted confirmation in the bounded transcript watcher.
        if (!tool.endsWith("_async")) {
          inputQuestion(payload.tool_use_id || payload.toolCall?.id || payload.call_id || "", questionText(payload.tool_input ?? {}));
        }
        break;
      }
      const isQuestion = tool === "ask_question" || tool.endsWith(":ask_question");
      if (isQuestion) {
        State.appendStep(agentId, stepLabel(tool, payload.tool_input ?? {}));
        // This is an observation, not a waiting hook that can receive an answer.
        // Keep the exact question and direct the user to its source application.
        inputQuestion(payload.tool_use_id || payload.toolCall?.id || `${sessionId}/${tool}/${Date.now()}/${++observedQuestionSequence}`,
          questionText(payload.tool_input ?? {}) || t("Needs input"));
      } else {
        showState("working");
        State.appendStep(agentId, stepLabel(tool, payload.tool_input ?? {}));
        surface("overview", false);
      }
      break;
    }

    case "PostToolUse":
      if (isCodex) ensurePill();
      if (payload.tool_name === "ask_question" || payload.tool_name?.endsWith(":ask_question")) {
        const active = State.tasks.find((entry) => entry.id === agentId)?.inputQuestion;
        const id = payload.tool_use_id || payload.toolCall?.id
          || (active?.sessionId === sessionId ? active?.id : undefined);
        if (id) resolveQuestion(id);
      }
      if (isCodex && ["request_user_input", "functions.request_user_input"].includes(payload.tool_name ?? "")) {
        const id = payload.tool_use_id || payload.toolCall?.id;
        if (id) resolveQuestion(id);
      }
      if (lateResult) {
        recordDiff(agentId, payload, false);
        break;
      }
      supersedeStop();
      // The question was answered in the terminal: the card would be lying.
      if (
        payload.tool_name === "AskUserQuestion" &&
        State.pendingApproval?.questions &&
        State.pendingApproval.sessionId === (payload.session_id ?? "")
      ) {
        Notices.acknowledgeRequest(State.pendingApproval.requestId);
        dropPendingCard(island);
      }
      showState("working");
      recordDiff(agentId, payload);
      break;

    case "PostToolUseFailure":
      if (lateResult) break;
      if (isCodex) ensurePill();
      supersedeStop();
      showState("working");
      State.appendStep(agentId, t("⚠ failed"));
      break;

    case "Notification": {
      const message = payload.message ?? "";
      if (message.trim()) Notices.add({
        key: `agent-message/${agentId}/${sessionId}/${message}/${Math.floor(Date.now() / 60000)}`,
        kind: "agents", source: agentName(validAgent ?? "claude"), title: message,
        detail: message, important: message.trim().endsWith("?"), pill: agentId,
        ...(message.trim().endsWith("?") ? { view: "question" as const } : {}),
      });
      const lower = message.toLowerCase();
      if (lower.includes("rate limit") || lower.includes("limite d")) {
        supersedeStop();
        State.updateTask(agentId, "ratelimit");
        Sound.play("rate");
      } else if (message.endsWith("?")) {
        ensurePill();
        supersedeStop();
        State.updateTask(agentId, "question");
        State.appendStep(agentId, message);
        if (!occupied() && State.focusTask?.id === SPOTIFY_ID && showsAlert(agentId, focused, true)) {
          island.alert("overview");
        }
      }
      break;
    }

    case "UserInputRequest":
      if (isCodex) inputQuestion(payload.tool_use_id ?? "", payload.message ?? "");
      break;

    case "Stop": {
      const key = completionKey(agentId, sessionId, payload.turn_id);
      const prior = Notices.items.find((item) => item.key === key);
      const message = payload.last_assistant_message?.trim() || payload.message?.trim() || "";
      if (prior) {
        // A second Stop can deliver the final reply later. Enrich the same
        // record without reopening an accepted alert or making it unread again.
        if (message) {
          Notices.add({ ...prior, detail: message });
            if (State.completionCard?.id === prior.id) State.completionCard.task.finalLine = toOneLine(message);
          const current = State.tasks.find((task) => task.id === agentId);
          if (current?.finishedOrigin?.sessionId === sessionId && current.state === "finished") {
            current.finalLine = toOneLine(message);
            State.notify();
          }
        }
        break;
      }
      // The first event after Nubo restarts can be the answer from an already
      // open Claude Code session. Route the card back to the session that sent it.
      if (isCodex || (sessionId && cwd)) ensurePill();
      else if (sessionId) {
        const task = State.tasks.find((entry) => entry.id === agentId);
        if (task) task.sessionId = sessionId;
      }
      showState("finished");
      const finishedTask = State.tasks.find((task) => task.id === agentId);
      if (finishedTask) finishedTask.finishedOrigin = {
        sessionId: sessionId || finishedTask.sessionId || null,
        path: cwd || finishedTask.sessionCwd || null,
        projectName: finishedTask.name,
      };
      // The Antigravity relay extracts the answer locally before forwarding
      // Stop. Claude Code and other agents can send the text directly.
      const detail = completionText(finishedTask, message);
      const finalText = toOneLine(detail);
      const notice = Notices.add({
        key,
        kind: "agents", source: State.tasks.find((task) => task.id === agentId)?.name ?? agentName(validAgent ?? "claude"),
        title: t("Session finished"), detail,
        important: false, pill: agentId, view: "finished",
      });
      if (finalText) {
        State.appendStep(agentId, finalText);
        const t = State.tasks.find((x) => x.id === agentId);
        if (t) t.finalLine = finalText;
      }
      const asking = finishedTask?.inputQuestion && !finishedTask.inputQuestion.acknowledged;
      const eligible = focused || agentId === focusBeforeAlert || agentId === State.focusBeforeApproval ||
        State.settings.alertsFromAllPills || isCodex;
      const lookup = !asking && eligible && !!finishedTask;
      // With the session's terminal already in front, the end is seen there:
      // no chime for it (the lookup below says, within 1.2 s).
      if (!lookup) Sound.play("finish");
      if (!asking && eligible && finishedTask) {
        const snapshot = { ...finishedTask, state: "finished" as const, steps: [...finishedTask.steps] };
        const deliver = reserveAlert();
        if (occupied()) State.setPillBadge(agentId, "finished");
        const ready = (visible: boolean) => {
          if (!visible) Sound.play("finish");
          const current = State.tasks.find(task => task.id === agentId);
          // The pill moved on: with this session's next turn the card is out of
          // date, with another session's work it is not.
          const movedOn = current?.finishedOrigin === snapshot.finishedOrigin && current?.state !== "finished";
          const byAnother = !!sessionId && !Sessions.get(agentId, sessionId)?.busy && otherBusy() != null;
          const stale = !current || (movedOn && !byAnother);
          deliver(() => {
            const item = Notices.items.find(entry => entry.id === notice.id);
            if (stale || !item || item.read) return;
            snapshot.finalLine = toOneLine(item.detail) || finalText;
            if (visible && State.mode !== "expanded" && !hasPendingReminders()) {
              island.showCompactCompletion(agentId, snapshot.finalLine || t("Session finished"), notice.id, snapshot);
              return;
            }
            showsAlert(agentId, State.focusId === agentId, true);
            State.completionCard = { id: notice.id, task: snapshot };
            if (isCodex) {
              island.alert("finished");
              Notices.present("finished", agentId, undefined, notice.id);
            } else surface("finished", true, notice.id);
          });
        };
        if (!IS_TAURI) ready(false);
        else {
          let timeout: number;
          let timedOut = false, failed = false;
          const fallback = new Promise<boolean>(resolve => {
            timeout = window.setTimeout(() => { timedOut = true; resolve(false); }, 1200);
          });
          const lookup = Bridge.completionInForeground(sessionId, validAgent ?? "claude")
            .catch(() => { failed = true; return false; });
          void Promise.race([lookup, fallback]).then(visible => {
            window.clearTimeout(timeout);
            void Bridge.event("agents", failed ? "warn" : "ok", "completion_foreground", { agent: validAgent ?? "claude", visible: visible === true, timeout: timedOut, failed });
            ready(visible === true);
          });
        }
      } else State.setPillBadge(agentId, asking ? "approval" : "finished");
      cancelStopTimer(agentId);
      stopTimers.set(
        agentId,
        window.setTimeout(() => {
          stopTimers.delete(agentId);
          if (finishedTask?.inputQuestion && !finishedTask.inputQuestion.acknowledged) return;
          // While the island is open the alert's card stays on its own pill, and the
          // pill you had comes back when it closes (island.ts), as on the Mac. An agent
          // pill about to go hands the front back now.
          if (alertPill === agentId && ((isExternalAgent && !isCodex) || State.mode !== "expanded")) restoreAlertFocus();
          const other = otherBusy();
          if (other || heldByRequest(agentId, sessionId)) {
            if (State.tasks.find((task) => task.id === agentId)?.pillBadge === "finished") State.setPillBadge(agentId, null);
            if (other) showSession(other);
          } else if (isExternalAgent && !isCodex) {
            State.removeTask(agentId);
          } else {
            State.updateTask(agentId, "idle");
            State.setPillBadge(agentId, null);
          }
        }, RESPONSE_ALERT_SECONDS * 1000),
      );
      break;
    }

    case "Interrupt":
      // Codex: the user stopped the turn. Back to idle, nothing to celebrate.
      supersedeStop();
      {
        const other = otherBusy();
        if (other) showSession(other);
        else {
          State.updateTask(agentId, "idle");
          State.setPillBadge(agentId, null);
        }
      }
      {
        const current = State.tasks.find((entry) => entry.id === agentId);
        if (current?.inputQuestion) {
          delete current.inputQuestion;
          if (State.view === "question" && State.focusId === agentId && !State.pendingApproval) island.setView("overview");
        }
      }
      break;

    case "StopFailure":
      const failure = Notices.add({ key: `error/${agentId}/${sessionId}/${Math.floor(Date.now() / 10000)}`,
        kind: "agents", source: agentName(validAgent ?? "claude"), title: t("Error"),
        detail: payload.message || t("Session stopped on an error."), important: true, pill: agentId, view: "error" });
      supersedeStop();
      showState("error");
      Sound.play("error");
      if (occupied()) State.setPillBadge(agentId, "error");
      if (focused || State.settings.alertsFromAllPills || agentId === focusBeforeAlert) {
        enqueueAlert(() => {
          if (!Notices.items.some(item => item.id === failure.id && !item.read)) return;
          if (showsAlert(agentId, State.focusId === agentId, true)) surface("error", true, failure.id);
        });
      } else State.setPillBadge(agentId, "error");
      break;

    case "SessionEnd": {
      const task = State.tasks.find((entry) => entry.id === agentId);
      const shown = task?.sessionId ?? "";
      const other = otherBusy();
      if (other) {
        // One of several sessions closed: the pill stays with those at work.
        if (cancelStopTimer(agentId) && task?.pillBadge === "finished") State.setPillBadge(agentId, null);
        if (shown === sessionId || task?.state === "finished") showSession(other);
        break;
      }
      // The pill shows another session, which has not ended.
      if (sessionId && shown && shown !== sessionId && Sessions.get(agentId, shown)) break;
      // Nothing left for the timer to do, and it must not outlive the session: a
      // recreated pill could otherwise be removed by the old timer.
      cancelStopTimer(agentId);
      State.clearSessionDiffs(agentId);
      if (isExternalAgent) {
        State.removeTask(agentId);
      } else {
        State.updateTask(agentId, "idle");
        clearSession(agentId);
      }
      break;
    }

    case "SubagentStart":
      if (isCodex) {
        ensurePill();
        supersedeStop();
        State.updateTask(agentId, "working");
      }
      State.appendStep(agentId, t("+ subagent"));
      break;

    case "SubagentStop":
      // Claude Code's own helpers (the prompt suggestion after each turn) end
      // with a SubagentStop of empty agent_type and never start one. Shown, it
      // pushed the turn's last edit off the ticker a few seconds after Stop.
      if (payload.agent_type === "") break;
      State.appendStep(agentId, t("• subagent done"));
      break;

    case "PermissionRequest": {
      const requestId = payload.request_id ?? "";
      // If this exact request is already showing or queued, ack again and leave it alone
      if (State.pendingApproval?.requestId === requestId || State.approvalQueue.some((x) => x.requestId === requestId)) {
        if (requestId) void Bridge.approvalAck(requestId);
        break;
      }

      // Several requests can wait at once (several sessions or agents): they
      // queue and the card shows the oldest. Past the cap, the newest goes back
      // to its own terminal.
      const totalPending = (State.pendingApproval ? 1 : 0) + State.approvalQueue.length;
      if (totalPending >= MAX_PENDING) {
        if (requestId) void Bridge.approvalDecline(requestId, "queue_full");
        break;
      }

      ensurePill();
      supersedeStop();
      const tool = payload.tool_name ?? "Tool";
      const input = payload.tool_input ?? {};
      // Claude Code (including Claude Desktop) asking a question is not a permission to grant: the island
      // shows the options and sends back the one that was picked.
      const isClaude = !isExternalAgent || validAgent === "claude-desktop";
      const questions = isClaude ? askedQuestions(tool, input) : null;
      const view = questions ? "question" : "approval";

      const info: ApprovalInfo = {
        requestId,
        sessionId,
        ...(toolCallId ? { toolCallId } : {}),
        pillId: agentId,
        tool,
        command: approvalTarget(tool, input),
        ...(payload.nubo_command_cut === true ? { commandCut: true } : {}),
        ...(questions ? { questions } : {}),
        arrivedAt: performance.now(),
      };
      Notices.add({ key: `request/${requestId}`, kind: "agents",
        source: State.tasks.find((task) => task.id === agentId)?.name ?? agentId,
        title: questions ? t("Question") : t("Permission required"), detail: tool,
        important: true, pill: agentId, request: requestId, target: "approval" });

      // Nubo answers within 105 s or not at all; after that the terminal has
      // taken over and the card would be lying.
      armRequestTimeout(island, requestId);
      Sound.play(view);
      // A card that only says the last one moved to the terminal makes way.
      if (State.pendingApproval?.expired) leaveExpiredCard(island);
      if (requestMustWait()) {
        // Another request is up, or the user is busy in the island: this one
        // waits in line, its pill badged, and what is on screen stays as it is.
        State.approvalQueue.push(info);
        if (!State.pendingApproval) enqueueRequest(() => {
          if (State.approvalQueue[0] !== info) return;
          State.approvalQueue.shift();
          State.beginApproval(info);
          State.updateTask(agentId, view);
          island.alert(view);
        });
        State.setPillBadge(agentId, "approval");
        if (requestId) void Bridge.approvalAck(requestId);
        break;
      }
      // The card always comes up, even over another pill or an island that is
      // already open: its pill comes to the front, and the one you were on
      // comes back once you answer (Mac #117, #120).
      State.beginApproval(info);
      // The relay's short ack window closes in 800 ms; everything below this
      // line is synchronous, so the card really is up by the time it lands.
      if (requestId) void Bridge.approvalAck(requestId);
      State.updateTask(agentId, view);
      // Any agent's card (Claude Code, Codex, Copilot CLI, Muse Code) comes up
      // the same way: beginApproval brought its pill to the front.
      island.alert(view);
      break;
    }

    default:
      break;
  }
  State.notify();
}
