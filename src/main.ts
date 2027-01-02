// Entry point: boot the bridge, wire the island, start the greeting.

import "./style.css";
import { uiFailureLocation } from "./core/ui-diagnostics";
import { settleIslandZoom } from "./island/zoom-settle";
import { Bridge, IS_TAURI, onEvent, reloadOnResume } from "./core/bridge";
import { Sound } from "./core/sound";
import type { DockFrame, IslandEdge } from "./core/dock";
import { State, type Settings } from "./core/state";
import { Island } from "./island/island";
import { registerHookHandlers } from "./island/hooks";
import { registerPhoneLink } from "./island/phone-link";
import { registerIntegrationHandlers, refreshConfigured } from "./island/integrations";
import { registerShortcutHandlers } from "./island/shortcuts";
import { registerVoiceHandlers } from "./island/voice";
import { applySpotify, registerSpotifyHandlers } from "./island/spotify";
import { registerTodoReminders } from "./island/todo";
import { registerWhatsAppHandlers } from "./island/whatsapp";
import { SPOTIFY_ID } from "./core/spotify";
import { Recap } from "./recap/recap";
import { Updates } from "./island/update";
import { WhatsNew } from "./whats-new/controller";
import { Tutorial } from "./island/tutorial";
import { onLanguageChange, resolveLanguage, useLanguage, systemLanguages } from "./i18n/i18n";

/** Shows the language Settings asks for ("" = the system's, when Nubo has it). */
function applyLanguage() {
  return useLanguage(resolveLanguage(State.settings.language, systemLanguages()));
}

async function main() {
  void Bridge.event("island", "ok", "boot_begin");
  const root = document.getElementById("root");
  if (!root) return;
  root.style.visibility = "hidden";

  void Sound.preload();

  // Place on the assigned monitor first, then settle zoom before canvases size
  // their bitmaps from devicePixelRatio.
  await settleIslandZoom({
    reposition: () => Bridge.reposition(),
    fit: (dpr) => Bridge.fitZoom(dpr),
    dpr: () => window.devicePixelRatio || 1,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  void Bridge.event("island", "ok", "zoom_settled", { dpr: window.devicePixelRatio, viewport: `${window.innerWidth}x${window.innerHeight}` });

  const island = new Island(root);
  // The dev previews (dev/*.html) drive the island from the console.
  if (import.meta.env.DEV) Object.assign(window, { __island: island, __state: State });

  const boot = await Bridge.boot();
  if (boot) {
    State.settings = { ...State.settings, ...boot.settings };
    State.paused = boot.paused ?? false;
  }
  // A language change redraws the island in place: the texts given as tl(…)
  // relabel themselves (views/dom.ts) and the views redraw the rest on this
  // sync. Nothing is rebuilt, so tasks, steps and the chat stay as they are.
  onLanguageChange(() => State.notify());
  await applyLanguage();
  // Rust shows the tray and its errors in the same language as the webview.
  void Bridge.setSystemLanguages(systemLanguages());
  island.applySettings();
  State.loadIntegrationTasks();
  if (boot && !boot.cursorPoll) island.followPageCursor();
  await island.desktop.init();

  await onEvent<{ x: number; y: number }>("cursor", ({ x, y }) => island.onCursor(x, y));
  await onEvent<boolean>("pointer-inside", (inside) => island.setPointerInside(inside));
  reloadOnResume();
  await onEvent<null>("closed-hover", () => island.wakeFromClosed());

  /** Pause has to reach Rust too, or the pollers keep calling out. */
  const setPaused = (on: boolean) => {
    if (State.paused === on) return;
    State.paused = on;
    void Bridge.setPaused(on);
    State.notify();
  };

  await onEvent<string>("tray", (what) => {
    switch (what) {
      case "settings":
        setPaused(false);
        island.alert("settings");
        break;
      case "open":
        setPaused(false);
        island.alert(State.defaultView());
        break;
      case "recap":
        setPaused(false);
        void Recap.open(island);
        break;
      case "wardrobe":
        setPaused(false);
        island.alert("wardrobe");
        break;
      // "Update Nubo to X…", only in the menu while a new version is out.
      case "update":
        setPaused(false);
        Updates.show();
        break;
      case "pause":
        setPaused(!State.paused);
        if (State.paused) island.fsm.forceHidden();
        else island.reveal();
        break;
    }
  });

  let zoomCheck: Promise<void> | null = null;
  const checkZoom = () =>
    (zoomCheck ??= settleIslandZoom({
      reposition: () => Bridge.reposition(),
      fit: (dpr) => Bridge.fitZoom(dpr),
      dpr: () => window.devicePixelRatio || 1,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }).finally(() => {
      zoomCheck = null;
      island.ensureRunning();
    }));

  await onEvent<DockFrame>("island-frame", (frame) => island.setDockFrame(frame));
  await onEvent<[IslandEdge, number] | null>("island-move-preview", (preview) => island.previewDock(preview));
  await onEvent<boolean>("island-move-end", (clicked) => island.finishDockMove(clicked, true));
  void Bridge.reposition();

  await onEvent<null>("screen-changed", async () => {
    await checkZoom();
    island.ensureRunning();
  });

  // A query only matches the ratio it was made for: once it changes, watch the
  // new one, or the next monitor's scale goes unnoticed and the zoom stays wrong.
  // One frame redraws Nubo at the new ratio, even while the loop is idle.
  const watchRatio = () => {
    window
      .matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      .addEventListener?.("change", () => {
        watchRatio();
        void checkZoom();
        island.ensureRunning();
      }, { once: true });
  };
  watchRatio();

  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) e.preventDefault();
    },
    { passive: false }
  );
  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && (e.key === "+" || e.key === "-" || e.key === "=" || e.key === "0")) {
      e.preventDefault();
    }
  });

  // Settings → Reload sounds: read the sounds folder again, and let them hear it.
  await onEvent<null>("sounds-changed", () => {
    void Sound.reload().then(() => Sound.play("pop"));
  });

  // The settings window writes preferences; apply them here without a restart.
  await onEvent<Settings>("settings-changed", (s) => {
    State.batch(() => {
      const previousMain = State.mainPillId;
      // Wardrobe saves are acknowledged separately; this snapshot may be older.
      State.settings = { ...State.settings, ...s, pillOutfits: State.settings.pillOutfits };
      island.applySettings();
      State.loadIntegrationTasks();
      if (State.mainPillId !== previousMain) State.setFocus(State.mainPillId);
    });
    void applyLanguage();
    void refreshConfigured();
  });

  registerHookHandlers(island);
  registerPhoneLink(island);
  registerIntegrationHandlers(island);
  registerShortcutHandlers(island, () => setPaused(false));
  registerVoiceHandlers();
  registerSpotifyHandlers(island);
  registerTodoReminders(island);
  registerWhatsAppHandlers(island);
  // New versions: Rust offers the card, the island opens it when nothing else waits.
  await Updates.register(island);
  // Rust may have read Spotify before this page listened: ask once.
  if (!State.paused && State.settings.activeIntegrations.includes(SPOTIFY_ID)) {
    void Bridge.spotifyRefresh().then((s) => s && applySpotify(island, s));
  }

  // Check both on activity and while idle so an already running app can notify.
  const checkRecap = () => void Recap.check(island);
  // What's new, once after an update: when the greeting is over, or a few
  // seconds in when there is no greeting (the card waits for a quiet island).
  const whatsNew = () => void WhatsNew.launch(island);
  island.onGreetingDone = () => {
    checkRecap();
    whatsNew();
  };
  window.setTimeout(whatsNew, 8000);
  island.onWake = checkRecap;
  await onEvent<null>("recap-check", checkRecap);
  if (IS_TAURI) window.setInterval(checkRecap, 60_000);

  let tutorialCheckQueued = false;
  const tryTutorial = () => {
    if (tutorialCheckQueued || !Tutorial.requested) return;
    tutorialCheckQueued = true;
    queueMicrotask(() => {
      tutorialCheckQueued = false;
      Tutorial.tryOpen(island);
    });
  };
  State.subscribe(tryTutorial);
  await onEvent("tutorial-replay", () => {
    Tutorial.request();
    setPaused(false);
    tryTutorial();
  });
  if (boot?.tutorialPending || (!IS_TAURI && new URLSearchParams(window.location.search).has("tutorial"))) {
    Tutorial.request();
  }
  root.style.visibility = "";
  island.launch();
  void Bridge.event("island", "ok", "boot_ready");
  tryTutorial();

  // In a plain browser there is no wake strip behind the cursor: make the whole
  // page wake the island so the visuals can be checked with `npm run dev`.
  if (!IS_TAURI) {
    document.addEventListener("click", () => Sound.resume(), { once: true });
  }
}

window.addEventListener("error", (event) => {
  void Bridge.event("island", "error", "ui_error", { at: uiFailureLocation(event.error) });
});
window.addEventListener("unhandledrejection", (event) => {
  void Bridge.event("island", "error", "ui_rejection", { at: uiFailureLocation(event.reason) });
});
void main().catch((error) => {
  void Bridge.event("island", "error", "boot_failed", { at: uiFailureLocation(error) });
});
