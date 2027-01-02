// The keys that bring a folded permission card or question back, for the
// cards and the compact island to show (core/shortcuts.ts goToAlertKeys).
//
// Read from the user's own bindings and from what Rust last said about them:
// a shortcut that is off, or that another app took, is never advertised.

import { Bridge, onEvent, type ShortcutsReport } from "../core/bridge";
import { goToAlertKeys } from "../core/shortcuts";
import { State } from "../core/state";

let report: ShortcutsReport | null = null;
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  const take = (fresh: ShortcutsReport | null | undefined) => {
    report = fresh && Array.isArray(fresh.actions) ? fresh : null;
    State.notify();
  };
  // Rust tells every window each time it registers the shortcuts again.
  void onEvent<ShortcutsReport>("shortcuts-status", take);
  void Bridge.shortcutsStatus().then(take, () => {});
}

/** "Ctrl+Alt+A", or null when nothing should be shown. */
export function alertShortcut(): string | null {
  listen();
  return goToAlertKeys(State.settings.shortcuts, report);
}

const SEEN_KEY = "nubo.foldHintSeen.v1";

/** True the first time only: the compact island tells the keys once, after a fold. */
export function firstFoldHint(): boolean {
  try {
    if (localStorage.getItem(SEEN_KEY)) return false;
    localStorage.setItem(SEEN_KEY, "1");
    return true;
  } catch {
    return false;
  }
}
