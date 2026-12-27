// What a screen reader is told when a request comes up, once per request: the
// cards are drawn again many times while they wait, and a live region there
// would repeat itself each time.

import { h } from "./dom";
import { t } from "../i18n/i18n";

/** Enough of a command to know what it is; the card has all of it. */
const SPOKEN = 200;

const region = h("div", { id: "announcer", class: "sr-only", role: "alert", "aria-live": "assertive", "aria-atomic": "true" });
let last = "";
let quiet: ReturnType<typeof setTimeout> | undefined;
/** Once said, it goes: read again later, it would speak of a request long answered. */
const CLEAR_MS = 10_000;

/** The region itself, to be placed once in the page and left there: one that comes with its text is not read. */
export const announcer = region;

/** Says `text` unless `key`, the request it speaks of, was the last thing said. */
export function announce(key: string, text: string) {
  if (key === last) return;
  last = key;
  region.textContent = text;
  clearTimeout(quiet);
  quiet = setTimeout(() => { region.textContent = ""; }, CLEAR_MS);
  (quiet as unknown as { unref?: () => void }).unref?.();
}

/** `text` as it is said: a long one by its start, saying that it goes on. */
export function spoken(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= SPOKEN ? line : `${line.slice(0, SPOKEN)}… ${t("The rest is on the card.")}`;
}
