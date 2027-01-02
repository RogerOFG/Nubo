// How long a permission card or question has left before the terminal takes
// over. Nubo answers a relay within 108 s (src-tauri/src/pipe.rs,
// DECISION_TIMEOUT, counted from a little after the request reaches the
// island); past that Claude Code asks in the terminal instead. Counting from
// the arrival here ends the countdown a moment early, never late. The island
// drops the card at 110 s (island/hooks.ts).

/** From the request's arrival to the moment the terminal takes over. */
export const APPROVAL_ANSWER_MS = 108_000;
/** The card shows what is left only in the last stretch. */
export const COUNTDOWN_FROM_MS = 30_000;
/** How long the card says "moved to the terminal" before it goes. */
export const EXPIRED_CARD_MS = 8_000;

/**
 * Milliseconds left to answer, counted from `arrivedAt` (performance.now()),
 * once fewer than COUNTDOWN_FROM_MS remain; null before that, or with no arrival
 * time. Never below 0.
 */
export function approvalTimeLeft(arrivedAt: number | undefined, nowMs: number): number | null {
  if (arrivedAt == null || !Number.isFinite(arrivedAt)) return null;
  const left = arrivedAt + APPROVAL_ANSWER_MS - nowMs;
  return left > COUNTDOWN_FROM_MS ? null : Math.max(0, left);
}

/** When the text next changes: the countdown's start, or the next whole second. */
export function nextCountdownTick(arrivedAt: number | undefined, nowMs: number): number | null {
  if (arrivedAt == null || !Number.isFinite(arrivedAt)) return null;
  const left = arrivedAt + APPROVAL_ANSWER_MS - nowMs;
  if (left <= 0) return null;
  if (left > COUNTDOWN_FROM_MS) return left - COUNTDOWN_FROM_MS;
  return (left % 1000) || 1000;
}

/** 25 400 ms → "0:26": whole seconds, rounded up, so 0:00 means it is over. */
export function formatTimeLeft(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
