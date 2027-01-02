// The island's own settings writes (sound, volume, the notification filter, the chat's model…).
// A write Rust refuses or cannot make is said in the notification list, like unsaved reminders
// (island/todo.ts); the Nubo window says it on its own page (hub/save.ts).

import { Bridge } from "./bridge";
import { Notices } from "./notifications";
import { State } from "./state";
import { t } from "../i18n/i18n";

/** The notice that the settings could not be written; there is one at most. */
export const SETTINGS_UNSAVED = "settings/unsaved";

/** Writes State.settings; false when they could not be saved, which the notification list then says. */
export async function saveSettings(): Promise<boolean> {
  const saved = await Bridge.saveSettings(State.settings);
  const old = Notices.items.find((item) => item.key === SETTINGS_UNSAVED);
  if (saved) {
    if (old) Notices.remove(old.id);
    return true;
  }
  Notices.add({
    key: SETTINGS_UNSAVED, kind: "nubo", source: "Nubo", title: t("Couldn't save"),
    detail: t("Your change could not be saved: it will be lost when Nubo restarts. Try again."),
    important: false,
  });
  return false;
}
