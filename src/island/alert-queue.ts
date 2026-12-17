import { State } from "../core/state";

// Reserve the slot before asking Windows about focus. A later, faster
// lookup must never jump ahead of an earlier notification.
type Slot = { play?: () => void };
const waiting: Slot[] = [];
let scheduled = false;
let playing = false;

export function occupied() {
  return State.paused || !!State.pendingApproval || State.compactNotice ||
    (State.mode === "expanded" && (State.isPinned || State.showingPlanDetail ||
      !["overview", "empty"].includes(State.view)));
}

function drain() {
  if (playing || occupied()) return;
  playing = true;
  try {
    while (waiting[0]?.play && !occupied()) {
      waiting.shift()!.play!();
    }
  } finally {
    playing = false;
  }
}

// Let the FSM finish folding and restoring the previous pill before
// opening a new card. No polling or timers while the island is in use.
State.subscribe(() => {
  if (!waiting.length || scheduled || occupied()) return;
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
