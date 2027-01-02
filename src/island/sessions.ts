// Which sessions of each agent have a turn open. A pill stands for an agent, but
// two terminals can run the same one: what one of them does (stop, close) must
// not hide that the other is still working. hooks.ts feeds this with every event
// and reads it wherever a pill would otherwise go back to idle.
//
// Closing a terminal by force sends no Stop, so an open turn also ends by itself
// after a long silence: a much longer one while a tool runs, since a build or a
// subagent can be quiet for an hour.

export interface AgentSession {
  agent: string;
  id: string;
  /** A turn is open: a prompt or a tool call came, and no Stop since. */
  busy: boolean;
  state: "thinking" | "working";
  name: string;
  cwd: string;
  /** What it was last doing, for the pill when it comes back to this session. */
  step: string | null;
  /** Tool calls that have started and not come back. */
  tools: Set<string>;
  /** Subagents started in this turn and not stopped yet (Claude Code's own helpers never count). */
  subagents: number;
  timer?: number;
}

/** An open turn without a tool running: Claude thinks for minutes, not a quarter of an hour. */
export const QUIET_MS = 15 * 60_000;
/** The same while a tool runs (a build, a subagent). */
export const QUIET_TOOL_MS = 2 * 3600_000;
/** Sessions remembered at once, the closed ones included; the oldest go first. */
const MAX_SESSIONS = 64;
const MAX_TOOLS = 32;

const sessions = new Map<string, AgentSession>();
const keyOf = (agent: string, id: string) => `${agent}/${id}`;

/**
 * Told when an open turn has been silent for too long. The session is already
 * closed; `hadTools` says whether a tool was still running (the long wait).
 */
let onQuiet: (session: AgentSession, hadTools: boolean) => void = () => {};

function disarm(s: AgentSession) {
  if (s.timer != null) window.clearTimeout(s.timer);
  s.timer = undefined;
}

function arm(s: AgentSession) {
  disarm(s);
  if (!s.busy) return;
  const hadTools = s.tools.size > 0;
  s.timer = window.setTimeout(() => {
    s.timer = undefined;
    s.busy = false;
    s.tools.clear();
    s.subagents = 0;
    onQuiet(s, hadTools);
  }, hadTools ? QUIET_TOOL_MS : QUIET_MS);
  // The tests run this in Node: the timer must not keep them alive.
  (s.timer as unknown as { unref?: () => void }).unref?.();
}

export const Sessions = {
  onQuiet(handler: (session: AgentSession, hadTools: boolean) => void) {
    onQuiet = handler;
  },

  get(agent: string, id: string): AgentSession | undefined {
    return sessions.get(keyOf(agent, id));
  },

  /** Any event of a session: it exists, and it is not silent. Opens no turn. */
  seen(agent: string, id: string, name: string, cwd: string): AgentSession {
    const key = keyOf(agent, id);
    const s = sessions.get(key) ??
      { agent, id, busy: false, state: "working" as const, name, cwd, step: null, tools: new Set<string>(), subagents: 0 };
    if (cwd) {
      s.name = name;
      s.cwd = cwd;
    }
    sessions.delete(key);
    sessions.set(key, s);
    if (sessions.size > MAX_SESSIONS) {
      const [oldest, dropped] = sessions.entries().next().value!;
      disarm(dropped);
      sessions.delete(oldest);
    }
    arm(s);
    return s;
  },

  /** The session is at work. A new prompt forgets the tools of the turn before. */
  work(s: AgentSession, state: AgentSession["state"]) {
    if (state === "thinking" || !s.busy) {
      s.tools.clear();
      s.subagents = 0;
    }
    s.busy = true;
    s.state = state;
    arm(s);
  },

  toolStarted(s: AgentSession, tool: string) {
    s.tools.add(tool);
    if (s.tools.size > MAX_TOOLS) s.tools.delete(s.tools.values().next().value!);
    arm(s);
  },

  toolEnded(s: AgentSession, tool: string) {
    s.tools.delete(tool);
    arm(s);
  },

  subagentStarted(s: AgentSession) {
    s.subagents = Math.min(s.subagents + 1, MAX_TOOLS);
  },

  /** A real subagent is done; a stop without its start (after a restart) is not below zero. */
  subagentEnded(s: AgentSession) {
    s.subagents = Math.max(0, s.subagents - 1);
  },

  /** Subagents at work in the session, 0 when it is not known. */
  subagentCount(agent: string, id: string | null | undefined): number {
    return id ? sessions.get(keyOf(agent, id))?.subagents ?? 0 : 0;
  },

  /** The turn is over. Its unfinished tools are kept, to know a late result by. */
  close(s: AgentSession) {
    s.busy = false;
    disarm(s);
  },

  remove(agent: string, id: string) {
    const s = sessions.get(keyOf(agent, id));
    if (!s) return;
    disarm(s);
    sessions.delete(keyOf(agent, id));
  },

  /** Another session of the agent with a turn open, the most recent one. */
  otherBusy(agent: string, id: string): AgentSession | null {
    let found: AgentSession | null = null;
    for (const s of sessions.values()) if (s.agent === agent && s.id !== id && s.busy) found = s;
    return found;
  },

  /** How many sessions of the agent have a turn open. */
  busyCount(agent: string): number {
    let n = 0;
    for (const s of sessions.values()) if (s.agent === agent && s.busy) n++;
    return n;
  },

  /** Forgets them all, timers included (tests). */
  clear() {
    for (const s of sessions.values()) disarm(s);
    sessions.clear();
  },

  get size() {
    return sessions.size;
  },
};
