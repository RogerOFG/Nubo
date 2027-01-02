// What each Claude Code session has cost, with which model, how full its
// context is and how long it has run: numbers Claude Code hands its status line, which Nubo's relay
// passes on (hook/src/statusline.rs). Kept in memory only.

import { t } from "../i18n/i18n";
import { formatDuration } from "../recap/summary";

export interface SessionStats {
  costUsd?: number;
  model?: string;
  /** 0–100. */
  contextPct?: number;
  /** How long the session has run, as Claude Code counts it. */
  durationMs?: number;
}

/** From here on the context is about to fill up. */
export const CONTEXT_FULL_PCT = 85;
const MAX_SESSIONS = 64;
const sessions = new Map<string, SessionStats>();

const amount = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

/** Keeps the numbers of a status line call; true when what the card shows changes. */
export function noteSessionStats(id: string | undefined, payload: Record<string, unknown>): boolean {
  if (!id) return false;
  const next: SessionStats = {};
  const cost = amount(payload.nubo_cost_usd);
  if (cost != null) next.costUsd = cost;
  const context = amount(payload.nubo_context_percent);
  if (context != null) next.contextPct = Math.min(100, context);
  const duration = amount(payload.nubo_duration_ms);
  if (duration != null) next.durationMs = duration;
  if (typeof payload.nubo_model === "string" && payload.nubo_model.trim()) next.model = payload.nubo_model.trim().slice(0, 60);
  if (Object.keys(next).length === 0) return false;
  const before = sessions.get(id);
  sessions.delete(id);
  sessions.set(id, next);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  return !before || statsText(before) !== statsText(next);
}

export const sessionStats = (id: string | null | undefined): SessionStats | null => (id ? sessions.get(id) : null) ?? null;

export function forgetSessionStats(id: string) {
  sessions.delete(id);
}

export function statsText(s: SessionStats): string {
  return [
    s.costUsd != null ? `$${s.costUsd.toFixed(2)}` : "",
    s.model ?? "",
    s.contextPct != null ? t("context {n}%", { n: Math.round(s.contextPct) }) : "",
    // Under a minute says nothing yet; then it changes once a minute at most.
    s.durationMs != null && s.durationMs >= 60_000 ? formatDuration(Math.floor(s.durationMs / 60_000)) : "",
  ].filter(Boolean).join(" · ");
}

export const contextNearlyFull = (s: SessionStats | null): boolean => (s?.contextPct ?? 0) >= CONTEXT_FULL_PCT;
