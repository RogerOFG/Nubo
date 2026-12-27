import { h } from "../views/dom";
import { t } from "../i18n/i18n";

/** The window's own line, over every page: a change that could not be saved. */
let alertLine: HTMLElement | null = null;
export function saveAlert(): HTMLElement {
  alertLine = h("div", { class: "hub-warn hub-save-alert", role: "alert" });
  alertLine.hidden = true;
  return alertLine;
}

/** Says why a change was not saved; null once one is, or on another page. */
export function reportSave(error: unknown) {
  if (!alertLine) return;
  const why = error === null ? "" : (error instanceof Error ? error.message : String(error ?? "")).replace(/^Error:\s*/, "");
  alertLine.textContent = error === null ? "" : why ? t("Could not save: {error}", { error: why }) : t("Couldn't save");
  alertLine.hidden = error === null;
}

/** One write at a time; keep the form intact until the native store confirms it. */
export function pageSave(page: HTMLElement) {
  const error = h("div", { class: "hub-warn", role: "alert" });
  error.hidden = true;
  page.append(error);
  let pending = false;
  return async (write: () => Promise<void>): Promise<"saved" | "failed" | "pending"> => {
    if (pending) return "pending";
    pending = true;
    error.textContent = "";
    error.hidden = true;
    const controls = [...page.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>("input, select, textarea, button")]
      .map(el => ({ el, disabled: el.disabled }));
    for (const { el } of controls) el.disabled = true;
    try {
      await write();
      return "saved";
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
      error.hidden = false;
      return "failed";
    } finally {
      for (const { el, disabled } of controls) el.disabled = disabled;
      pending = false;
    }
  };
}
