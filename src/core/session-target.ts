import type { AgentTask, ApprovalInfo } from "./state";
import type { IslandViewName } from "./layout";

/** A sole valid CLI host needs no chooser. Failure must remain a failure,
 * rather than marking the originating notification read. */
export async function openSingleSessionChoice(choices: readonly {id:string}[], open: (id:string)=>Promise<boolean|null>): Promise<boolean|null> {
  if(choices.length!==1)return null;
  try {return await open(choices[0].id)===true;}catch{return false;}
}

/** The picker's entry that resumes the session instead of choosing a window. */
export const RESUME_CHOICE = "nubo:resume";

/** Claude Code's session IDs: only one of these goes to `claude --resume`. */
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The pills of Claude Code's own sessions, which `claude --resume` can open again. */
const RESUMABLE_PILLS = new Set(["integration_claude", "agent_cursor"]);

/** A session "Resume in a new terminal" can open: Claude Code's, with its ID and its folder. */
export function canResume(taskId: string | undefined, target: { sessionId: string | null; path: string | null }): boolean {
  return !!taskId && RESUMABLE_PILLS.has(taskId) && !!target.sessionId && SESSION_UUID.test(target.sessionId)
    && !!target.path && /^(?:[a-z]:[\\/]|\/)/i.test(target.path);
}

/**
 * What "Open terminal" offers when the session's window was not found: a live
 * session's windows to choose from, never a second copy of it; an ended one,
 * only to resume it; when the system cannot tell (null), both.
 */
export function fallbackChoices<T>(windows: T[], alive: boolean | null, resumable: boolean): { windows: T[]; resume: boolean } {
  if (!resumable) return { windows, resume: false };
  if (alive === true) return { windows, resume: false };
  if (alive === false) return { windows: [], resume: true };
  return { windows, resume: true };
}

/** Resolve the source of the visible card, rather than a newer session on its pill. */
export function sessionTarget(task: AgentTask | null | undefined, view: IslandViewName, pending: ApprovalInfo | null) {
  if (view === "finished" && task?.finishedOrigin) return { ...task.finishedOrigin };
  if (view === "question" && !pending && task?.inputQuestion?.sessionId) {
    const same = task.sessionId === task.inputQuestion.sessionId;
    return { sessionId: task.inputQuestion.sessionId, path: same ? task.sessionCwd ?? null : null,
      projectName: same ? task.name : null };
  }
  if ((view === "approval" || view === "question") && pending && task && pending.pillId === task.id) {
    const same = task?.sessionId === pending.sessionId;
    return { sessionId: pending.sessionId, path: same ? task?.sessionCwd ?? null : null,
      projectName: same ? task?.name ?? null : null };
  }
  return { sessionId: task?.sessionId ?? null, path: task?.sessionCwd ?? null, projectName: task?.name ?? null };
}

// Only explicit choices become project defaults. Revalidate against the live
// HWND:PID list on each fallback. A direct session match always wins first.
export class ProjectWindows {
  private readonly selected = new Map<string, string>();
  private readonly byAgent = new Map<string, string>();
  private readonly folders = new Map<string, string>();

  private put(map: Map<string, string>, key: string, value: string) {
    map.delete(key);
    map.set(key, value);
    if (map.size > 256) map.delete(map.keys().next().value!);
  }

  private normalizePath(cwd: string | null | undefined): string | null {
    if (!cwd) return null;
    const path = cwd.replaceAll("\\", "/");
    if (!/^(?:[a-z]:\/|\/)/i.test(path)) return null;
    return path.replace(/\/+$/, "").toLowerCase();
  }

  observe(agent: string, session: string, cwd: string) {
    if (!agent || !session) return;
    const norm = this.normalizePath(cwd);
    if (!norm) return;
    this.put(this.folders, JSON.stringify([agent, session]), norm);
  }

  key(agent: string | undefined, session: string | null, fallbackPath?: string | null) {
    if (!agent) return null;
    const folder = this.folders.get(JSON.stringify([agent, session])) ?? this.normalizePath(fallbackPath);
    return folder ? JSON.stringify([agent, folder]) : null;
  }

  remember(key: string | null, id: string) {
    if (key) this.put(this.selected, key, id);
  }

  rememberAgent(agent: string | undefined, id: string) {
    if (agent) this.put(this.byAgent, agent, id);
  }

  candidates<T extends { id: string }>(key: string | null, choices: T[]): T[] {
    if (!key) return choices;
    const id = this.selected.get(key);
    if (!id) return choices;
    const live = choices.find(choice => choice.id === id);
    if (live) return [live];
    this.selected.delete(key);
    return choices;
  }

  /** The window last picked for this agent comes first, but is not opened
   * without asking: another project's session may live in any of the others. */
  agentFirst<T extends { id: string }>(agent: string | undefined, choices: T[]): T[] {
    if (!agent) return choices;
    const id = this.byAgent.get(agent);
    if (!id) return choices;
    const live = choices.find(choice => choice.id === id);
    if (live) return [live, ...choices.filter(choice => choice !== live)];
    this.byAgent.delete(agent);
    return choices;
  }
}

export const projectWindows = new ProjectWindows();
