import type { IslandViewName } from "../core/layout";
import { State } from "../core/state";

// Reserve the slot before asking Windows about focus. A later, faster
// lookup must never jump ahead of an earlier notification.
type Slot = { play?: () => void; request?: boolean };
const waiting: Slot[] = [];
let scheduled = false;
let playing = false;

export function occupied() {
  return State.paused || !!State.pendingApproval || State.compactNotice ||
    (State.mode === "expanded" && (State.isPinned || State.showingPlanDetail ||
      !["overview", "empty"].includes(State.view)));
}

/**
 * Cards that only inform. Some stay until they are answered (an update, the
 * recap) and any of them can be pinned, while a permission holds its agent and
 * lapses in under two minutes: it comes up over them.
 */
const GIVES_WAY: ReadonlySet<IslandViewName> = new Set([
  "overview", "empty", "recap", "update", "whatsNew", "tutorial", "finished", "error", "question", "note",
]);

/** Whether a permission or a question has to wait: another one is up, or the user is in the middle of something. */
export function requestMustWait() {
  return State.paused || !!State.pendingApproval || State.compactNotice ||
    (State.mode === "expanded" && !GIVES_WAY.has(State.view));
}

/** The alert to show now, if any: a waiting request first, else the oldest. */
function due(): Slot | undefined {
  const request = waiting.find((slot) => slot.request);
  if (request && !requestMustWait()) return request;
  return waiting[0]?.play && !occupied() ? waiting[0] : undefined;
}

function drain() {
  if (playing) return;
  playing = true;
  try {
    for (let slot = due(); slot; slot = due()) {
      waiting.splice(waiting.indexOf(slot), 1);
      slot.play!();
    }
  } finally {
    playing = false;
  }
}

// Let the FSM finish folding and restoring the previous pill before
// opening a new card. No polling or timers while the island is in use.
State.subscribe(() => {
  if (!waiting.length || scheduled || !due()) return;
  scheduled = true;
  queueMicrotask(() => { scheduled = false; drain(); });
});

export function reserveAlert() {
  const slot: Slot = {};
  waiting.push(slot);
  return (play: () => void) => {
    slot.play = play;
    drain();
  };
}

export function enqueueAlert(play: () => void) {
  reserveAlert()(play);
}

/** A permission or a question that had to wait (see requestMustWait). */
export function enqueueRequest(play: () => void) {
  waiting.push({ play, request: true });
  drain();
}
