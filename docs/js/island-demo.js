// Hero Live Windows 11 Desktop Simulator + Compact Scenario Bar + 3-State Visual Island Section
(function () {
  "use strict";

  const STATES = {
    top: {
      title: "Isla en la parte superior",
      edgeTag: "Vista superior o inferior",
      description:
        "En el borde superior o inferior de tu monitor, Nubo despliega tarjetas horizontales para tus sesiones de Claude Code, Codex, Spotify con letras o tareas.",
      simPreset: "edge-top",
      placeholderSrc: "assets/placeholders/placeholder-top.svg",
      realFile: "screenshot-state-top.png",
      fallbackRealFile: "screenshot-top.png",
      alt: "Espacio reservado para captura real de la isla en la parte superior",
    },
    side: {
      title: "Isla en un lateral",
      edgeTag: "Diseño vertical lateral",
      description:
        "Al anclarse al lateral izquierdo o derecho, la interfaz pasa automáticamente a una columna vertical estrecha para no tapar el menú superior ni el centro de tu ventana.",
      simPreset: "edge-right",
      placeholderSrc: "assets/placeholders/placeholder-side.svg",
      realFile: "screenshot-state-side.png",
      fallbackRealFile: "screenshot-side.png",
      alt: "Espacio reservado para captura real de la isla en un lateral",
    },
    compact: {
      title: "Isla en modo compacto",
      edgeTag: "Píldora compacta y tira de activación",
      description:
        "Cuando no necesitas el panel abierto, Nubo se reduce a una píldora discreta con la hora, el medidor del plan o la línea actual de la canción, o se oculta hasta acercar el cursor.",
      simPreset: "mode-compact",
      placeholderSrc: "assets/placeholders/placeholder-compact.svg",
      realFile: "screenshot-state-compact.png",
      fallbackRealFile: null,
      alt: "Espacio reservado para captura real de la isla en modo compacto",
    },
  };

  function sendSimPreset(preset) {
    const frame = document.getElementById("nubo-sim-frame");
    if (!frame || !frame.contentWindow) return;
    if (location.protocol === "file:") return;
    frame.contentWindow.postMessage({ type: "nubo-sim-command", preset }, location.origin);
  }

  function initHeroSimulator() {
    const frame = document.getElementById("nubo-sim-frame");
    const sizer = document.getElementById("sim-stage-sizer");
    const scaler = document.getElementById("sim-iframe-scaler");
    const presetButtons = Array.from(document.querySelectorAll("[data-sim-preset]"));

    const BASE_W = 920;
    const BASE_H = 540;
    function updateSimScale() {
      if (!sizer || !scaler) return;
      const w = sizer.clientWidth;
      if (!w) return;
      if (w >= BASE_W) {
        scaler.style.width = "100%";
        scaler.style.height = `${BASE_H}px`;
        scaler.style.transform = "none";
        sizer.style.height = `${BASE_H}px`;
      } else {
        const scale = w / BASE_W;
        scaler.style.width = `${BASE_W}px`;
        scaler.style.height = `${BASE_H}px`;
        scaler.style.transform = `scale(${scale.toFixed(4)})`;
        sizer.style.height = `${Math.round(BASE_H * scale)}px`;
      }
    }

    if ("ResizeObserver" in window && sizer) {
      new ResizeObserver(updateSimScale).observe(sizer);
    }
    window.addEventListener("resize", updateSimScale);
    updateSimScale();

    presetButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = btn.getAttribute("data-sim-preset");
        if (preset) sendSimPreset(preset);
      });
    });

    window.addEventListener("message", (ev) => {
      const data = ev.data;
      if (!data || data.type !== "nubo-sim-state") return;
      if (ev.origin !== location.origin || ev.source !== frame?.contentWindow) return;

      presetButtons.forEach((btn) => {
        const p = btn.getAttribute("data-sim-preset");
        let active = false;
        if (p === "mode-compact" && data.mode === "compact") active = true;
        else if (p === `edge-${data.edge}` && data.mode !== "compact") active = true;
        else if (p === "event-desktop-nubo" && data.nuboOnDesktop) active = true;
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
    });
  }

  function initIslandDemo(availableScreenshots) {
    initHeroSimulator();

    const tablist = document.getElementById("island-demo-tabs");
    const titleEl = document.getElementById("demo-state-title");
    const tagEl = document.getElementById("demo-state-tag");
    const descEl = document.getElementById("demo-state-desc");
    const captureImg = document.getElementById("demo-capture-img");
    const captureBadge = document.getElementById("demo-capture-badge");
    const captureFile = document.getElementById("demo-capture-file");
    const tryInSimBtn = document.getElementById("demo-try-in-sim");

    if (!tablist) return;

    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    let activeKey = "top";

    function applyState(key) {
      activeKey = key in STATES ? key : "top";
      const cfg = STATES[activeKey];
      tabs.forEach((tab) => {
        const selected = tab.dataset.state === activeKey;
        tab.setAttribute("aria-selected", selected ? "true" : "false");
        tab.setAttribute("tabindex", selected ? "0" : "-1");
      });

      if (titleEl) titleEl.textContent = cfg.title;
      if (tagEl) tagEl.textContent = cfg.edgeTag;
      if (descEl) descEl.textContent = cfg.description;

      if (captureImg) {
        const avail = availableScreenshots || new Set();
        const chosenReal = avail.has(cfg.realFile)
          ? cfg.realFile
          : cfg.fallbackRealFile && avail.has(cfg.fallbackRealFile)
          ? cfg.fallbackRealFile
          : null;
        const capture = captureImg.closest("figure");
        if (capture) capture.hidden = !chosenReal;
        if (captureFile) captureFile.hidden = true;

        if (chosenReal) {
          captureImg.src = `assets/screenshots/${chosenReal}`;
          captureImg.alt = `${cfg.title} — captura real de Nubo`;
          if (captureBadge) {
            captureBadge.textContent = "CAPTURA REAL VERIFICADA";
            captureBadge.classList.add("is-real");
          }
          if (captureFile) captureFile.textContent = `assets/screenshots/${chosenReal}`;
        } else {
          captureImg.src = cfg.placeholderSrc;
          captureImg.alt = cfg.alt;
          if (captureBadge) {
            captureBadge.textContent = "ESPACIO RESERVADO · PLACEHOLDER";
            captureBadge.classList.remove("is-real");
          }
          if (captureFile) captureFile.textContent = `docs/assets/screenshots/${cfg.realFile}`;
        }
      }
    }

    if (tryInSimBtn) {
      tryInSimBtn.addEventListener("click", () => {
        const cfg = STATES[activeKey] || STATES.top;
        sendSimPreset(cfg.simPreset);
        document.getElementById("simulador-hero")?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }

    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => applyState(tab.dataset.state));
      tab.addEventListener("keydown", (ev) => {
        let nextIndex = null;
        if (ev.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
        else if (ev.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (ev.key === "Home") nextIndex = 0;
        else if (ev.key === "End") nextIndex = tabs.length - 1;
        if (nextIndex !== null) {
          ev.preventDefault();
          tabs[nextIndex].focus();
          applyState(tabs[nextIndex].dataset.state);
        }
      });
    });

    applyState("top");
    return applyState;
  }

  window.NuboIslandDemo = { init: initIslandDemo, sendPreset: sendSimPreset };
})();
