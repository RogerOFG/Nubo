import type { AgentTask, ApprovalInfo } from "./state";
import type { IslandViewName } from "./layout";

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
