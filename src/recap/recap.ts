// Weekly recap — when the card opens, and what it shows. Port of
// AppDelegate.checkMondayRecap / openWeeklyRecap.
//
// It opens on its own once a week, from 8 am on the chosen day, at the first of:
//   * the launch greeting ending (the app starting that day),
//   * an agent starting work (SessionStart / UserPromptSubmit — Rust sends
//     `recap-check` when it sees one),
//   * the island waking from hidden (the user coming back to the machine).
//   * an idle check (once a minute, in main.ts).
// It can also be opened any time from the tray: "Weekly recap".

import { Bridge, IS_TAURI } from "../core/bridge";
import type { IslandViewName } from "../core/layout";
import { State } from "../core/state";
import { Notices } from "../core/notifications";
import { t } from "../i18n/i18n";
import {
  DEFAULT_PREFS, dayKey, mondayOf, previousWeekStart, sampleHistory, shouldAutoShow, summarize,
  type RecapPrefs, type WeeklySummary,
} from "./summary";

/** What the recap needs from the island. */
export interface RecapHost {
  alert(view: IslandViewName): void;
}

/** Views the Monday card may replace; anything else is the user busy with something. */
const QUIET_VIEWS: ReadonlySet<IslandViewName> = new Set(["overview", "empty"]);

/** Same 1.5 s as the Mac, so it never lands on top of the event that triggered it. */
const SHOW_DELAY_MS = 1500;

export class RecapController {
  summary: WeeklySummary | null = null;
  prefs: RecapPrefs = { ...DEFAULT_PREFS };
  /** Bumped on every load, so the view knows to rebuild (and leave share mode). */
  version = 0;
  private checking = false;
  private lastAutoWeek = "";

  /** Reads last week from Rust. A plain browser (`npm run dev`) gets the sample week. */
  async load(now = new Date()): Promise<WeeklySummary | null> {
    const start = previousWeekStart(now);
    const history = IS_TAURI
      ? await Bridge.recapHistory(start.getTime() / 1000)
      : sampleHistory(start);
    this.prefs = { ...DEFAULT_PREFS, ...(history?.prefs ?? {}) };
    this.summary = history ? summarize(history, start) : null;
    if (this.summary) Notices.add({ key: `recap/${dayKey(start)}`, kind: "nubo", source: "Nubo",
      title: t("Weekly recap"), detail: `${start.toLocaleDateString()} – ${this.summary.weekEnd.toLocaleDateString()}`,
      important: true, target: "recap" });
    this.version++;
    return this.summary;
  }

  /** Tray → Weekly recap. Shows the card even for an empty week. */
  async open(host: RecapHost, now = new Date()) {
    await this.load(now);
    host.alert("recap");
  }

  /** Show the previous full week once, when the configured day has arrived. */
  async check(host: RecapHost, now = new Date()) {
    const week = dayKey(mondayOf(now));
    if (this.checking || this.lastAutoWeek === week || !this.quiet() || !IS_TAURI) return;
    this.checking = true;
    let scheduled = false;
    try {
      const prefs = await Bridge.recapPrefs();
      if (!prefs?.enabled || !shouldAutoShow(now, prefs.lastShownWeek, prefs.notificationDay)) return;
      if (!(await this.load(now))) return;
      window.setTimeout(async () => {
        try {
          if (!this.quiet()) return;
          const current = await Bridge.recapPrefs();
          if (!current?.enabled || !shouldAutoShow(now, current.lastShownWeek, current.notificationDay)
              || !this.quiet()) return;
          host.alert("recap");
          this.lastAutoWeek = week;
          this.prefs.lastShownWeek = week;
          await Bridge.recapMarkShown(week);
        } finally {
          this.checking = false;
        }
      }, SHOW_DELAY_MS);
      scheduled = true;
    } finally {
      if (!scheduled) this.checking = false;
    }
  }

  private quiet(): boolean {
    if (State.paused || State.pendingApproval) return false;
    return !State.compactNotice && (State.mode !== "expanded" || (!State.isPinned && !State.showingPlanDetail && QUIET_VIEWS.has(State.view)));
  }

  async setHideProjects(hide: boolean) {
    this.prefs.hideProjects = hide;
    await Bridge.recapSetHideProjects(hide);
  }
}

export const Recap = new RecapController();
