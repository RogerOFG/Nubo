import { Bridge, type ConfigurationPreview } from "../core/bridge";
import { h } from "../views/dom";
import { settingsCard } from "./parts";
import { t } from "../i18n/i18n";

const MAX_BYTES = 8 * 1024 * 1024;

export function configurationSection(): HTMLElement {
  let text: string | null = null;
  let busy = false;
  const feedback = h("p", { class: "hint", role: "status", "aria-live": "polite" });
  const preview = h("div", { class: "configuration-preview", hidden: true });
  const picker = h("input", { type: "file", accept: ".json,application/json", hidden: true });
  const save = h("button", { text: t("Export configuration"), onclick: () => void exportCopy() });
  const load = h("button", { text: t("Import configuration"), onclick: () => picker.click() });
  const restore = h("button", { text: t("Restore and restart"), onclick: () => void importCopy() });
  const cancel = h("button", { text: t("Cancel"), onclick: () => { text = null; preview.hidden = true; } });
  const details = h("div", { class: "configuration-counts" });
  const name = h("strong", { class: "configuration-filename" });
  preview.append(name, details,
    h("p", { class: "hint", text: t("Import replaces the saved preferences and included lists. Nubo will restart. A copy of your previous configuration is kept.") }),
    h("div", { class: "general-actions" }, restore, cancel));
  const el = settingsCard(t("Configuration backup"),
    h("p", { class: "hint", text: t("Includes preferences, accessories, quick texts, tasks, notes and dictation customizations.") }),
    h("p", { class: "hint", text: t("Passwords, API keys, device links and histories are not included.") }),
    h("div", { class: "general-actions" }, save, load), picker, preview, feedback);

  function setBusy(on: boolean) {
    busy = on;
    for (const control of [save, load, restore, cancel, picker]) control.disabled = on;
    el.setAttribute("aria-busy", String(on));
  }
  async function exportCopy() {
    if (busy) return;
    setBusy(true); feedback.textContent = "";
    try {
      const path = await Bridge.configurationExport();
      if (path) feedback.textContent = t("Configuration exported.") + " " + path;
    } catch {
      feedback.textContent = t("Could not complete the configuration backup.");
    } finally { setBusy(false); }
  }
  function describe(data: ConfigurationPreview) {
    const counts = [[t("Settings"), data.settings], [t("Quick texts"), data.snippets],
      [t("Tasks"), data.tasks], [t("Notes"), data.notes]] as const;
    details.replaceChildren(...counts.map(([label, value]) =>
      h("span", {}, h("b", { text: String(value) }), " " + label)));
    if (data.dictation) details.append(h("span", { text: t("Dictation") }));
  }
  picker.addEventListener("change", () => void selectCopy());
  async function selectCopy() {
    if (busy) return;
    const file = picker.files?.[0];
    picker.value = "";
    text = null; preview.hidden = true; feedback.textContent = "";
    if (!file) return;
    if (file.size > MAX_BYTES) { feedback.textContent = t("Choose a Nubo configuration backup of up to 8 MB."); return; }
    setBusy(true);
    try {
      const source = await file.text();
      const data = await Bridge.configurationPreview(source);
      text = source; name.textContent = file.name; describe(data); preview.hidden = false;
    } catch {
      feedback.textContent = t("Choose a Nubo configuration backup of up to 8 MB.");
    } finally { setBusy(false); }
  }
  async function importCopy() {
    if (busy || text === null) return;
    setBusy(true); feedback.textContent = "";
    try {
      await Bridge.configurationImport(text);
      feedback.textContent = t("Restart Nubo to apply the imported configuration.");
      await Bridge.configurationRestart();
    } catch {
      feedback.textContent = t("Could not complete the configuration backup.");
    } finally { setBusy(false); }
  }
  void Bridge.configurationStatus().then(status => {
    if (status === "restored") {
      feedback.textContent = t("Configuration restored.");
    } else if (status === "restore-error") {
      feedback.textContent = t("Could not restore the configuration backup.");
    }
  });
  return el;
}
