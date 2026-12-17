// New versions in the island — port of MacUpdater's card side. Rust
// (src-tauri/src/update.rs) does the looking, the downloading and the
// schedule; it offers the card ("update-offer") and the island opens it only
// when nothing else waits there, then says so (`update_shown`), which starts
// the day before the same question or version comes back.

import { occupied, enqueueAlert } from "./alert-queue";
import { Bridge, onEvent } from "../core/bridge";
import type { BotEmoteName, IslandViewName } from "../core/layout";
import { Sound } from "../core/sound";
import { State } from "../core/state";
import { NO_UPDATE, mayOffer, type UpdateOffer, type UpdateStatus } from "../core/update";
import { updateWaiting, type Later } from "../whats-new/whats-new";
import { Notices } from "../core/notifications";
import { t } from "../i18n/i18n";

/**
 * "Later" for the blue Nubo (whats-new.ts): which version, and when. Rust
 * keeps its own snooze for the card coming back by itself; this one only says
 * whether Nubo stays blue and a click opens on the update. A per-install
 * convenience, so the webview's storage is enough: lost, Nubo is blue again.
 */
const LATER_KEY = "nubo.update.later";

function readLater(): Later | null {
  try {
    const raw = window.localStorage?.getItem(LATER_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Later>;
    return typeof v.version === "string" && typeof v.at === "number" ? { version: v.version, at: v.at } : null;
  } catch {
    return null;
  }
}

function writeLater(later: Later) {
  try {
    window.localStorage?.setItem(LATER_KEY, JSON.stringify(later));
  } catch {
    // Storage refused: the blue only comes back sooner.
  }
}

/** What the update card needs from the island. */
export interface UpdateHost {
  alert(view: IslandViewName): void;
  collapse(): void;
  emote(name: BotEmoteName): void;
}

class UpdateController {
  status: UpdateStatus = { ...NO_UPDATE };
  /** The card asks "Get new versions from the island?". */
  asking = false;
  private host: UpdateHost | null = null;

  private deferred?: { offer: UpdateOffer; version?: string };

  async register(host: UpdateHost) {
    this.deferred = undefined;
    this.host = host;
    const status = await Bridge.updateStatus();
    if (status) this.status = status;
    this.recordAvailable();
    await onEvent<UpdateStatus>("update-status", (s) => {
      const previousPhase = this.status.phase;
      this.status = s;
      if (s.phase.kind === "error" && (previousPhase.kind !== "error" || previousPhase.message !== s.phase.message)) {
        Notices.add({ key: `update-error/${s.latest?.version ?? s.current}/${s.phase.message}/${Math.floor(Date.now() / 60000)}`,
          kind: "updates", source: "Nubo", title: t("Error"), detail: s.phase.message, important: true, target: "update" });
      }
      this.recordAvailable();
      State.notify();
      this.syncTray();
    });
    await onEvent<UpdateOffer>("update-offer", (offer) => this.offer(offer));
    this.syncTray();
    // A day after Later the blue comes back, island hidden or not: a look every half hour.
    if (!this.trayLook) {
      const look = setInterval(() => this.syncTray(), 30 * 60 * 1000) as unknown as { unref?: () => void };
      look.unref?.(); // the tests run this in Node: the timer must not keep them alive
      this.trayLook = true;
    }
  }

  private trayBlue = false;
  private recordAvailable() {
    const latest = this.status.latest;
    if (!latest) return;
    Notices.add({ key: `update/${latest.version}`, kind: "updates", source: "Nubo",
      title: t("Nubo {version} is out", { version: latest.version }), detail: latest.headline ?? "",
      important: true, target: "update" });
  }
  private trayLook = false;

  /** The tray Nubo follows: blue while a new version waits, like the island's. */
  private syncTray() {
    const on = this.waiting();
    if (on === this.trayBlue) return;
    this.trayBlue = on;
    void Bridge.trayUpdateHint(on);
  }

  offer(offer: UpdateOffer, deferred = false) {
    const host = this.host;
    if (!host) return;
    if (offer !== "show" && !State.paused && occupied() &&
        !(State.mode === "expanded" && State.view === "update")) {
      const version = this.status.latest?.version;
      if (offer === "announce" && !version) return;
      if (this.deferred?.offer === offer && this.deferred.version === version) return;
      const ticket = this.deferred = { offer, version };
      enqueueAlert(() => {
        if (this.deferred !== ticket) return;
        this.deferred = undefined;
        if (offer === "announce" ? this.status.latest?.version !== version : this.status.consent != null) return;
        this.offer(offer, true);
      });
      return;
    }
    const now = {
      paused: State.paused,
      pending: State.pendingApproval != null,
      mode: State.mode,
      view: State.view,
    };
    if (!deferred && !mayOffer(offer, now)) return;
    this.deferred = undefined;
    if (offer === "ask") {
      this.asking = true;
      void Bridge.updateShown("ask");
      host.alert("update");
      return;
    }
    // Rust offers only a version that is out; the status may just be a moment behind.
    if (!this.status.latest && offer === "announce") return;
    this.asking = false;
    host.alert("update");
    if (offer === "announce") {
      void Bridge.updateShown("announce");
      host.emote("surprised");
      Sound.play("peek");
    }
  }

  /** Tray → "Update Nubo to X…", Settings → Install X. */
  show() {
    this.offer("show");
  }

  answer(yes: boolean) {
    this.asking = false;
    void Bridge.updateSetConsent(yes);
    this.syncTray();
    this.host?.collapse();
  }

  install() {
    Notices.acknowledge("update");
    void Bridge.updateInstall();
  }

  openPage() {
    Notices.acknowledge("update");
    void Bridge.updateOpenPage();
  }

  later() {
    Notices.acknowledge("update");
    const version = this.status.latest?.version;
    if (version) {
      this.laterMemo = { version, at: Date.now() };
      writeLater(this.laterMemo);
    }
    void Bridge.updateLater();
    this.host?.collapse();
    State.notify();
    this.syncTray();
  }

  private laterMemo: Later | null | undefined;

  /** A newer version waits for the user (Nubo turns blue, a click opens on it). */
  waiting(nowMs = Date.now()): boolean {
    if (this.laterMemo === undefined) this.laterMemo = readLater();
    return !this.asking && updateWaiting(this.status, this.laterMemo, nowMs);
  }

  /** OK on a failed update or on "up to date". */
  dismiss() {
    Notices.acknowledge("update");
    void Bridge.updateDismiss();
    this.host?.collapse();
  }
}

export const Updates = new UpdateController();
