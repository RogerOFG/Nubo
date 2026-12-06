import { N_, language, t } from "../i18n/i18n";
import { Tutorial, type TutorialDestination } from "../island/tutorial";
import { h } from "./dom";
import type { ViewHost } from "./views";

const TITLES = {
  island: N_("Meet your island"),
  completion: N_("Codex finished a task"),
  reminder: N_("Time to check your tasks"),
  choose: N_("What would you like to try?"),
};
const EXAMPLES = {
  completion: N_("Nubo can tell you when an assistant finishes."),
  reminder: N_("Nubo can remind you when a task is due."),
};
const DESTINATIONS: ReadonlyArray<[TutorialDestination, string]> = [
  ["tasks", N_("New task")],
  ["spotify", N_("Explore Spotify")],
  ["agents", N_("Set up an assistant")],
];

function action(label: string, run: () => void, primary = false) {
  return h("button", { class: `btn ${primary ? "primary" : "secondary"}`, type: "button", onclick: run },
    h("span", { text: label }));
}

export function buildTutorial(windows: boolean): ViewHost {
  const stack = h("div", { class: "stack tutorial-stack" });
  const el = h("div", { class: "view alert-card" }, h("div", { class: "card tutorial-card" }, stack));
  let rendered = "";
  return {
    el,
    sync() {
      const step = Tutorial.step;
      if (!step) return;
      const key = `${step}:${language()}`;
      if (rendered === key) return;
      rendered = key;
      const restoreFocus = stack.contains(document.activeElement);
      const index = step === "island" ? 1 : step === "choose" ? 3 : 2;
      const sample = step === "completion" || step === "reminder";
      const buttons = h("div", { class: "actions tutorial-actions" });
      if (step === "choose") {
        for (const [destination, label] of DESTINATIONS) {
          buttons.append(action(t(label), () => Tutorial.exit(destination), destination === "tasks"));
        }
        buttons.append(action(t("Done"), () => Tutorial.exit()));
      } else {
        buttons.append(action(sample ? t("OK") : t("Next"), () => Tutorial.next(), true));
        if (step === "island") buttons.append(action(t("Try closing"), () => Tutorial.tryClosing()));
      }
      const body = sample
        ? h("div", { class: `tutorial-example ${step}` },
          h("span", { class: "tutorial-example-label", text: t("Example alert") }),
          h("h2", { class: "title", text: t(TITLES[step]) }),
          h("p", { class: "tutorial-copy", text: t(EXAMPLES[step]) }))
        : h("div", { class: "tutorial-content" },
          h("h2", { class: "title", text: t(TITLES[step]) }),
          step === "island" ? h("p", { class: "tutorial-copy", text: windows
            ? t("Use the handle to move the island. Click Nubo to open it again after closing.")
            : t("Click Nubo to open the island again after closing.") }) : null);
      stack.replaceChildren(
        h("div", { class: "tutorial-header" },
          h("span", { class: "tutorial-progress", text: `${t("Island tutorial")} · ${index}/3` }),
          h("button", { class: "link-btn tutorial-skip", type: "button", text: t("Skip tutorial"), onclick: () => Tutorial.exit() })),
        body,
        buttons,
      );
      if (restoreFocus) buttons.querySelector("button")?.focus();
    },
  };
}
