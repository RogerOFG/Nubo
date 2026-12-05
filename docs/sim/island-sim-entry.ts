// Entry point compiled to docs/js/compiled/island-sim.js + island-sim.css
// Runs Nubo's ACTUAL Island (src/main.ts) + real DesktopNubo (BotEngine + desktop-logic.ts)
// inside the simulated Windows 11 desktop sandbox.

import "./tauri-mock";
import "../../src/main";

import type { IslandEdge } from "../../src/core/dock";
import type { BotEmoteName, IslandViewName } from "../../src/core/layout";
import { setLyricsBack, setLyricsView } from "../../src/core/lyrics";
import { Sound } from "../../src/core/sound";
import { SPOTIFY_ID } from "../../src/core/spotify";
import { State } from "../../src/core/state";
import { Bridge, onEvent, emitToWindow } from "../../src/core/bridge";
import { BotEngine } from "../../src/nubo/engine";
import {
  DESKTOP_EVENTS, DOUBLE_CLICK_MS, DRAG_THRESHOLD, PANEL_SIZE,
  agentActive, gaze, isOverBody, lookOrigin,
  type DesktopSnapshot, type Point,
} from "../../src/nubo/desktop-logic";
import type { Island } from "../../src/island/island";
import {
  MockState, emitEvent, registerDesktopDelegate, registerIslandMoveDelegate, simLanguage,
} from "./tauri-mock";

declare global {
  interface Window {
    __island?: Island;
    __state?: typeof State;
    nuboSim?: NuboSimApi;
  }
}

export interface NuboSimApi {
  setEdge(edge: IslandEdge): void;
  setMode(mode: "expanded" | "compact"): void;
  openView(view: IslandViewName): void;
  openPlan(which: "claude" | "codex"): void;
  triggerPermission(): void;
  triggerQuestion(): void;
  triggerSpotifyLyrics(): void;
  triggerDropFile(): void;
  toggleDesktopNubo(): void;
  setPreset(preset: string): void;
}

const DRAW_W = PANEL_SIZE * 0.8;
const SIDE = (PANEL_SIZE - DRAW_W) / 2;

class SimDesktopNubo {
  private engine = new BotEngine();
  private canvas: HTMLCanvasElement;
  private snap: DesktopSnapshot = {
    state: "idle",
    outfit: "none",
    soundEnabled: false,
    soundVolume: 0.12,
    paused: false,
    dancing: false,
  };
  private visible = false;
  private pos: Point = { x: 0, y: 0 };
  private cursor: Point | null = null;
  private timer: number | null = null;
  private lastDraw = 0;

  private press: { client: Point; startPos: Point } | null = null;
  private dragging = false;
  private pokeTimer: number | null = null;
  private hoverLoveTimer: number | null = null;
  private hoveringBody = false;
  private lastLoveAt = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const dpr = this.dpr();
    canvas.width = Math.round(PANEL_SIZE * dpr);
    canvas.height = Math.round(PANEL_SIZE * dpr);
    this.engine.particleOverhang = 0;
    this.engine.setState("idle", true);
    this.engine.onDizzy = () => void emitToWindow("island", DESKTOP_EVENTS.dizzy);
    this.resetSpot();
    this.wireInput();
    void this.listen();
  }

  private dpr() {
    return Math.min(2, window.devicePixelRatio || 1);
  }

  private resetSpot() {
    const vw = window.innerWidth || 960;
    const vh = window.innerHeight || 560;
    this.pos = {
      x: Math.max(24, vw - PANEL_SIZE - 42),
      y: Math.max(64, vh - PANEL_SIZE - 64),
    };
    this.applyPos();
  }

  private applyPos() {
    this.canvas.style.left = `${Math.round(this.pos.x)}px`;
    this.canvas.style.top = `${Math.round(this.pos.y)}px`;
  }

  private clampPos(p: Point): Point {
    const vw = window.innerWidth || 960;
    const vh = window.innerHeight || 560;
    return {
      x: Math.max(4, Math.min(vw - PANEL_SIZE - 4, p.x)),
      y: Math.max(4, Math.min(vh - PANEL_SIZE - 44, p.y)),
    };
  }

  private async listen() {
    await onEvent<DesktopSnapshot>(DESKTOP_EVENTS.state, (s) => {
      this.snap = s;
      if (agentActive(s.state)) this.engine.setState(s.state);
      else this.engine.setState(s.state);
      this.schedule();
    });
    await onEvent<{ emote: BotEmoteName; duration: number }>(DESKTOP_EVENTS.emote, (e) => {
      this.engine.triggerEmote(e.emote, e.duration);
      this.schedule();
    });
    await onEvent<boolean>(DESKTOP_EVENTS.visible, (on) => {
      this.setVisible(on);
    });
    await onEvent<string>(DESKTOP_EVENTS.flight, (kind) => {
      if (kind === "out") {
        this.canvas.style.transition = "opacity 0.35s ease, transform 0.35s cubic-bezier(0.22, 1, 0.36, 1)";
        this.canvas.style.opacity = "1";
        this.canvas.style.transform = "scale(1)";
      }
    });
    await emitToWindow("island", DESKTOP_EVENTS.ready);
  }

  setVisible(on: boolean) {
    this.visible = on;
    this.canvas.hidden = !on;
    this.canvas.style.pointerEvents = on ? "auto" : "none";
    if (on) {
      this.engine.setState(this.snap.state, true);
      this.engine.setOutfit(this.snap.outfit, false);
      this.applyPos();
      this.schedule();
    } else {
      if (this.timer != null) window.clearTimeout(this.timer);
      this.timer = null;
      this.hoveringBody = false;
      this.clearLoveTimer();
    }
    notifyParent();
  }

  moveTo(p: Point) {
    this.pos = this.clampPos(p);
    this.applyPos();
  }

  flyOutAnimated(islandRect: DOMRect | null) {
    const target = {
      x: Math.max(24, (window.innerWidth || 960) - PANEL_SIZE - 44),
      y: Math.max(76, (window.innerHeight || 560) - PANEL_SIZE - 68),
    };
    const start = islandRect
      ? { x: islandRect.left + islandRect.width / 2 - PANEL_SIZE / 2, y: islandRect.top + 8 }
      : { x: (window.innerWidth || 960) / 2 - PANEL_SIZE / 2, y: 24 };
    this.pos = start;
    this.canvas.style.transition = "none";
    this.canvas.style.opacity = "0";
    this.canvas.style.transform = "scale(0.65)";
    this.applyPos();
    this.setVisible(true);
    requestAnimationFrame(() => {
      this.canvas.style.transition =
        "left 0.42s cubic-bezier(0.22, 1, 0.36, 1), top 0.42s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.3s ease, transform 0.38s cubic-bezier(0.3, 1.2, 0.4, 1)";
      this.pos = this.clampPos(target);
      this.applyPos();
      this.canvas.style.opacity = "1";
      this.canvas.style.transform = "scale(1)";
      window.setTimeout(() => {
        this.canvas.style.transition = "";
      }, 450);
    });
  }

  flyHomeAnimated(islandRect: DOMRect | null): Promise<void> {
    return new Promise((resolve) => {
      const target = islandRect
        ? { x: islandRect.left + islandRect.width / 2 - PANEL_SIZE / 2, y: islandRect.top + 8 }
        : { x: (window.innerWidth || 960) / 2 - PANEL_SIZE / 2, y: 18 };
      this.canvas.style.transition =
        "left 0.32s cubic-bezier(0.22, 1, 0.36, 1), top 0.32s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.28s ease, transform 0.3s ease";
      this.pos = target;
      this.applyPos();
      this.canvas.style.opacity = "0";
      this.canvas.style.transform = "scale(0.6)";
      window.setTimeout(() => {
        this.canvas.style.transition = "";
        this.canvas.style.opacity = "1";
        this.canvas.style.transform = "scale(1)";
        this.setVisible(false);
        resolve();
      }, 330);
    });
  }

  private schedule() {
    if (this.timer != null || !this.visible) return;
    const due = Math.max(0, this.lastDraw + 1000 / 30 - performance.now());
    this.timer = window.setTimeout(() => {
      requestAnimationFrame((t) => {
        this.timer = null;
        this.frame(t);
      });
    }, due);
  }

  private frame(now: number) {
    if (!this.visible) return;
    const dt = Math.min(0.05, Math.max(0, (now - this.lastDraw) / 1000));
    this.lastDraw = now;
    this.draw(dt);
    this.schedule();
  }

  private draw(dt: number) {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const e = this.engine;
    e.setOutfit(this.snap.outfit, true);
    if (this.cursor) {
      const g = gaze(lookOrigin(this.pos.x, this.pos.y), this.cursor);
      e.lookX = g.lookX;
      e.lookY = g.lookY;
    }
    e.setDancing(this.snap.dancing);
    e.update(dt);
    const dpr = this.dpr();
    if (this.canvas.width !== Math.round(PANEL_SIZE * dpr)) {
      this.canvas.width = Math.round(PANEL_SIZE * dpr);
      this.canvas.height = Math.round(PANEL_SIZE * dpr);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, SIDE * dpr, 0);
    ctx.save();
    e.applyDance(ctx, DRAW_W, PANEL_SIZE);
    e.draw(ctx, DRAW_W, PANEL_SIZE);
    ctx.restore();
  }

  private localPoint(ev: MouseEvent): Point {
    const r = this.canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  private clearLoveTimer() {
    if (this.hoverLoveTimer != null) {
      window.clearTimeout(this.hoverLoveTimer);
      this.hoverLoveTimer = null;
    }
  }

  private wireInput() {
    window.addEventListener("mousemove", (ev) => {
      this.cursor = { x: ev.clientX, y: ev.clientY };
      if (!this.visible) return;
      const local = this.localPoint(ev);
      const over = isOverBody(local);
      if (over && !this.hoveringBody && !this.dragging) {
        this.hoveringBody = true;
        this.engine.blink();
        this.hoverLoveTimer = window.setTimeout(() => {
          this.hoverLoveTimer = null;
          if (!this.hoveringBody || this.dragging) return;
          if (performance.now() / 1000 - this.lastLoveAt < 5) return;
          this.lastLoveAt = performance.now() / 1000;
          this.engine.triggerEmote("love");
        }, 1400);
      } else if (!over && this.hoveringBody) {
        this.hoveringBody = false;
        this.clearLoveTimer();
      }
      if (this.press) {
        const dx = ev.clientX - this.press.client.x;
        const dy = ev.clientY - this.press.client.y;
        if (!this.dragging && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
          this.dragging = true;
          this.clearLoveTimer();
          if (this.pokeTimer != null) {
            window.clearTimeout(this.pokeTimer);
            this.pokeTimer = null;
          }
        }
        if (this.dragging) {
          this.moveTo({ x: this.press.startPos.x + dx, y: this.press.startPos.y + dy });
        }
      }
    });

    this.canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || !isOverBody(this.localPoint(ev))) return;
      this.press = {
        client: { x: ev.clientX, y: ev.clientY },
        startPos: { ...this.pos },
      };
      this.dragging = false;
      try {
        this.canvas.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
    });

    window.addEventListener("pointerup", () => {
      if (!this.press) return;
      const wasDragging = this.dragging;
      this.press = null;
      this.dragging = false;
      if (wasDragging) {
        const islandEl = document.getElementById("island");
        const ir = islandEl?.getBoundingClientRect();
        const cx = this.pos.x + PANEL_SIZE / 2;
        const cy = this.pos.y + PANEL_SIZE / 2;
        const droppedOnIsland =
          ir != null &&
          cx >= ir.left - 12 &&
          cx <= ir.right + 12 &&
          cy >= ir.top - 12 &&
          cy <= ir.bottom + 12;
        if (droppedOnIsland) {
          emitEvent(DESKTOP_EVENTS.dropped, { from: "desktop", home: true });
        }
        return;
      }
      if (this.pokeTimer != null) window.clearTimeout(this.pokeTimer);
      this.pokeTimer = window.setTimeout(() => {
        this.pokeTimer = null;
        this.engine.slap();
        this.schedule();
      }, DOUBLE_CLICK_MS);
    });

    this.canvas.addEventListener("dblclick", (ev) => {
      if (!isOverBody(this.localPoint(ev))) return;
      if (this.pokeTimer != null) {
        window.clearTimeout(this.pokeTimer);
        this.pokeTimer = null;
      }
      void emitToWindow("island", DESKTOP_EVENTS.home);
    });

    this.canvas.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      if (isOverBody(this.localPoint(ev))) {
        void emitToWindow("island", DESKTOP_EVENTS.wardrobe);
      }
    });
  }
}

let currentEdge: IslandEdge = "top";

function notifyParent() {
  if (window.parent === window) return;
  try {
    window.parent.postMessage(
      {
        type: "nubo-sim-state",
        edge: currentEdge,
        mode: State.mode,
        view: State.view,
        nuboOnDesktop: State.nuboOnDesktop,
        focusId: State.focusId,
      },
      location.origin,
    );
  } catch {
    /* ignore */
  }
}

function edgeAnchor(edge: IslandEdge): number {
  const vw = window.innerWidth || 960;
  const vh = window.innerHeight || 560;
  return edge === "left" || edge === "right" ? Math.round((vh - 42) / 2) : Math.round(vw / 2);
}

function seedMockSessions() {
  const nowSec = Math.floor(Date.now() / 1000);

  // Claude Code session + real editable diff
  emitEvent("hook", {
    hook_event_name: "SessionStart",
    session_id: "sess-claude-demo",
    cwd: "C:\\dev\\Nubo",
  });
  emitEvent("hook", {
    hook_event_name: "UserPromptSubmit",
    session_id: "sess-claude-demo",
    cwd: "C:\\dev\\Nubo",
    prompt: "Optimizar acoplamiento lateral y modo compacto en Windows 11",
  });
  emitEvent("hook", {
    hook_event_name: "PostToolUse",
    session_id: "sess-claude-demo",
    cwd: "C:\\dev\\Nubo",
    tool_name: "Edit",
    tool_input: {
      file_path: "C:\\dev\\Nubo\\src\\island\\island.ts",
      old_string: [
        "const compactGap = 8;",
        "const dockOffset = 0.5;",
        "return dockRect(edge, anchor, vw, vh, w, h);",
      ].join("\n"),
      new_string: [
        "const compactGap = 10;",
        "const dockOffset = clamp(offset, 0.08, 0.92);",
        "// Respeta el área de trabajo de Windows 11 en los cuatro bordes",
        "return dockRect(edge, anchor, vw, vh, w, h);",
      ].join("\n"),
    },
  });
  emitEvent("hook", {
    hook_event_name: "PreToolUse",
    session_id: "sess-claude-demo",
    cwd: "C:\\dev\\Nubo",
    tool_name: "Read",
    tool_input: { file_path: "C:\\dev\\Nubo\\src\\core\\dock.ts" },
  });
  emitEvent("hook", {
    hook_event_name: "StatusLine",
    rate_limits: {
      five_hour: { used_percentage: 38, resets_at: nowSec + 7200 },
      seven_day: { used_percentage: 62, resets_at: nowSec + 259200 },
    },
  });

  // Codex session + diff
  emitEvent("hook", {
    hook_event_name: "SessionStart",
    nubo_agent: "codex",
    session_id: "sess-codex-demo",
    cwd: "C:\\dev\\Nubo",
  });
  emitEvent("hook", {
    hook_event_name: "UserPromptSubmit",
    nubo_agent: "codex",
    session_id: "sess-codex-demo",
    cwd: "C:\\dev\\Nubo",
    prompt: "Generar script de empaquetado MSIX y firma SHA-256",
  });
  emitEvent("hook", {
    hook_event_name: "PostToolUse",
    nubo_agent: "codex",
    session_id: "sess-codex-demo",
    cwd: "C:\\dev\\Nubo",
    tool_name: "Write",
    tool_input: {
      file_path: "C:\\dev\\Nubo\\scripts\\pack-msix-windows.ps1",
      content: [
        "$ErrorActionPreference = 'Stop'",
        "$version = '0.5.14'",
        "Write-Host \"Empaquetando Nubo v$version MSIX...\"",
        "Get-FileHash .\\dist\\Nubo.msix -Algorithm SHA256",
      ].join("\n"),
    },
  });

  // Spotify + GitHub
  MockState.refreshSpotify();
  MockState.emitGitHubIntegration();
}

function updateDesktopClock() {
  const clockEl = document.getElementById("win-tray-clock");
  const dateEl = document.getElementById("win-tray-date");
  if (!clockEl || !dateEl) return;
  const now = new Date();
  clockEl.textContent = now.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  dateEl.textContent = now.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function initDesktopSandbox() {
  const wait = () => {
    const island = window.__island;
    if (!island) {
      requestAnimationFrame(wait);
      return;
    }
    setupWithIsland(island);
  };
  wait();
}

function setupWithIsland(island: Island) {
  const desktopCanvas = document.getElementById("desktop-nubo-canvas");
  const desktopNubo = desktopCanvas instanceof HTMLCanvasElement ? new SimDesktopNubo(desktopCanvas) : null;

  // Wire Desktop Nubo <-> Island bridge delegates
  registerDesktopDelegate({
    getInfo: () => ({ mode: "window", onDesktop: false }),
    flyOut: async () => {
      if (!desktopNubo) return false;
      const ir = document.getElementById("island")?.getBoundingClientRect() ?? null;
      desktopNubo.flyOutAnimated(ir);
      return true;
    },
    flyHome: async () => {
      if (!desktopNubo) return true;
      const ir = document.getElementById("island")?.getBoundingClientRect() ?? null;
      await desktopNubo.flyHomeAnimated(ir);
      return true;
    },
    pickUp: async (x, y) => {
      if (!desktopNubo) return false;
      desktopNubo.moveTo({ x: x - PANEL_SIZE / 2, y: y - PANEL_SIZE / 2 });
      desktopNubo.setVisible(true);
      const onMove = (ev: MouseEvent) => {
        desktopNubo.moveTo({ x: ev.clientX - PANEL_SIZE / 2, y: ev.clientY - PANEL_SIZE / 2 });
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        const ir = document.getElementById("island")?.getBoundingClientRect();
        const overIsland =
          ir != null &&
          ev.clientX >= ir.left - 16 &&
          ev.clientX <= ir.right + 16 &&
          ev.clientY >= ir.top - 16 &&
          ev.clientY <= ir.bottom + 16;
        if (overIsland) desktopNubo.setVisible(false);
        emitEvent(DESKTOP_EVENTS.dropped, { from: "island", home: overIsland });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return true;
    },
    setAsleep: () => {},
    dragBegin: () => [0, 0],
    dragMove: () => {},
    dragEnd: () => {},
  });

  // Wire Island edge-drag move delegate (drag compact island or header grip to snap edges!)
  registerIslandMoveDelegate({
    beginMove: async (startX, startY) => {
      let moved = false;
      let previewEdge: IslandEdge = currentEdge;
      const onMove = (ev: MouseEvent) => {
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
        moved = true;
        const vw = window.innerWidth || 960;
        const vh = window.innerHeight || 560;
        const dTop = ev.clientY;
        const dBottom = vh - ev.clientY;
        const dLeft = ev.clientX;
        const dRight = vw - ev.clientX;
        const min = Math.min(dTop, dBottom, dLeft, dRight);
        if (min === dLeft) previewEdge = "left";
        else if (min === dRight) previewEdge = "right";
        else if (min === dBottom) previewEdge = "bottom";
        else previewEdge = "top";
        emitEvent("island-move-preview", [previewEdge, 1]);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (moved) {
          currentEdge = previewEdge;
          State.settings.islandDock.edge = previewEdge;
          island.setDockFrame({ edge: previewEdge, anchor: edgeAnchor(previewEdge) });
        }
        emitEvent("island-move-end", !moved);
        notifyParent();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return true;
    },
    center: () => {
      island.setDockFrame({ edge: currentEdge, anchor: edgeAnchor(currentEdge) });
    },
    cancel: () => {
      emitEvent("island-move-end", false);
    },
  });

  // Seed mock data once boot has finished and open overview immediately so visitors see the live island
  let autoOpened = false;
  window.setTimeout(() => {
    seedMockSessions();
    island.setDockFrame({ edge: "top", anchor: edgeAnchor("top") });
    if (!autoOpened) {
      autoOpened = true;
      island.alert("overview");
    }
    notifyParent();
  }, 280);

  window.addEventListener("resize", () => {
    island.setDockFrame({ edge: currentEdge, anchor: edgeAnchor(currentEdge) });
  });

  State.subscribe(() => {
    notifyParent();
  });

  // Expose Scenario Director API
  let reqSeq = 1;
  const api: NuboSimApi = {
    setEdge(edge) {
      currentEdge = edge;
      State.settings.islandDock.edge = edge;
      island.setDockFrame({ edge, anchor: edgeAnchor(edge) });
      if (State.mode !== "expanded") island.alert("overview");
      notifyParent();
    },
    setMode(mode) {
      autoOpened = true;
      if (mode === "compact") {
        island.collapse();
      } else {
        island.alert(State.view === "greeting" ? "overview" : State.view);
      }
      notifyParent();
    },
    openView(view) {
      autoOpened = true;
      if (view === "overview") {
        State.showingPlanDetail = false;
      }
      island.alert(view);
      notifyParent();
    },
    openPlan(which) {
      autoOpened = true;
      State.planDetailIsCodex = which === "codex";
      State.showingPlanDetail = true;
      island.alert("overview");
      State.notify();
      notifyParent();
    },
    triggerPermission() {
      autoOpened = true;
      const reqId = `sim-perm-${reqSeq++}`;
      emitEvent("hook", {
        hook_event_name: "PermissionRequest",
        request_id: reqId,
        session_id: "sess-claude-demo",
        cwd: "C:\\dev\\Nubo",
        tool_name: "Bash",
        tool_input: { command: "npm test -- --run" },
      });
      notifyParent();
    },
    triggerQuestion() {
      autoOpened = true;
      const reqId = `sim-ask-${reqSeq++}`;
      emitEvent("hook", {
        hook_event_name: "PermissionRequest",
        request_id: reqId,
        session_id: "sess-claude-demo",
        cwd: "C:\\dev\\Nubo",
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            {
              question: "¿Dónde prefieres anclar la isla mientras programas?",
              multiSelect: false,
              options: [
                { label: "Borde superior", description: "Clásico horizontal centrado con acceso rápido." },
                { label: "Lateral derecho", description: "Tarjetas verticales junto al editor." },
                { label: "Modo compacto", description: "Píldora mínima con hora y letras." },
              ],
            },
          ],
        },
      });
      notifyParent();
    },
    triggerSpotifyLyrics() {
      autoOpened = true;
      MockState.setSpotifyPlaying(true);
      setLyricsView(true);
      setLyricsBack(false);
      State.showingPlanDetail = false;
      State.setFocus(SPOTIFY_ID);
      island.alert("overview");
      State.notify();
      notifyParent();
    },
    triggerDropFile() {
      autoOpened = true;
      if (currentEdge === "left" || currentEdge === "right") {
        api.setEdge("top");
      }
      const ir = document.getElementById("island")?.getBoundingClientRect();
      const px = ir ? ir.left + ir.width / 2 : (window.innerWidth || 960) / 2;
      const py = ir ? ir.top + 60 : 60;
      emitEvent("tauri://drag-enter", { paths: ["C:\\dev\\Nubo\\README.md"], position: { x: px, y: py } });
      emitEvent("tauri://drag-over", { position: { x: px, y: py } });
      window.setTimeout(() => {
        emitEvent("tauri://drag-drop", {
          paths: ["C:\\dev\\Nubo\\README.md"],
          position: { x: px, y: py },
        });
      }, 650);
      notifyParent();
    },
    toggleDesktopNubo() {
      autoOpened = true;
      island.flyOutOrHome();
      notifyParent();
    },
    setPreset(preset) {
      switch (preset) {
        case "edge-top": api.setEdge("top"); break;
        case "edge-right": api.setEdge("right"); break;
        case "edge-bottom": api.setEdge("bottom"); break;
        case "edge-left": api.setEdge("left"); break;
        case "mode-expanded": api.setMode("expanded"); api.openView("overview"); break;
        case "mode-compact": api.setMode("compact"); break;
        case "view-tasks": api.openView("tasks"); break;
        case "view-snippets": api.openView("snippets"); break;
        case "view-wardrobe": api.openView("wardrobe"); break;
        case "view-chat": api.openView("prompt"); break;
        case "plan-claude": api.openPlan("claude"); break;
        case "plan-codex": api.openPlan("codex"); break;
        case "event-permission": api.triggerPermission(); break;
        case "event-question": api.triggerQuestion(); break;
        case "event-spotify": api.triggerSpotifyLyrics(); break;
        case "event-drop": api.triggerDropFile(); break;
        case "event-desktop-nubo": api.toggleDesktopNubo(); break;
      }
    },
  };

  window.nuboSim = api;

  // Listen for Scenario Director commands from parent docs/index.html
  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin || ev.source !== window.parent) return;
    const data = ev.data as { type?: string; preset?: string } | null;
    if (!data || data.type !== "nubo-sim-command" || !data.preset) return;
    Sound.resume();
    api.setPreset(data.preset);
  });

  // Wire interactive desktop shortcut buttons in the simulated Windows 11 desktop
  document.getElementById("win-drop-file-chip")?.addEventListener("click", () => {
    api.triggerDropFile();
  });
  document.getElementById("win-nubo-shortcut")?.addEventListener("click", () => {
    api.toggleDesktopNubo();
  });

  updateDesktopClock();
  window.setInterval(updateDesktopClock, 15_000);
}

document.documentElement.lang = simLanguage;
if (simLanguage === "en") {
  document.title = "Nubo — interactive Windows desktop demo";
  document.getElementById("win-desktop")?.setAttribute("aria-label", "Simulated Windows 11 desktop");
  document.getElementById("desktop-nubo-canvas")?.setAttribute("aria-label", "Nubo floating on the desktop");
}
initDesktopSandbox();
