import type { AgentTask } from "./state";
import { lastTextStep } from "./diff";
import { t } from "../i18n/i18n";

/** The card and its historical snapshot must use the same completion text. */
export function completionText(task: AgentTask | null | undefined, message?: string | null): string {
  return message?.trim() || (task?.id === "agent_codex" ? t("Done")
    : (task && lastTextStep(task.steps)) || t("Session finished"));
}
