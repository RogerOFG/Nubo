// Real Nubo canvases powered by Nubo's compiled engine (docs/js/compiled/nubo-engine.js):
// - Navbar brand mini Nubo
// - Personalization & Wardrobe stage (cursor tracking, hover hearts, 3-click dizzy, drag spring physics)
// - Subtle mini-bots on the 6 Integration cards
(function () {
  "use strict";

  const R = window.NuboRealEngine;
  if (!R) {
    console.warn("[nubo-web] NuboRealEngine not loaded");
    return;
  }

  const {
    BotEngine,
    hexToRGB,
    drawWardrobeIcon,
    OUTFIT_SELECTIONS,
    seasonalOutfit,
    PILL_PALETTE,
    gaze,
    setLanguage,
  } = R;

  if (typeof setLanguage === "function") setLanguage("es");

  const PALETTE_ITEMS = [
    { name: "Lavanda Nubo (predeterminado)", hex: null, swatch: "linear-gradient(135deg, #F2EFFF 0%, #8B7CF7 100%)" },
    { name: "Blanco nube", hex: PILL_PALETTE[0], swatch: PILL_PALETTE[0] },
    { name: "Coral alerta", hex: PILL_PALETTE[1], swatch: PILL_PALETTE[1] },
    { name: "Ámbar cálido", hex: PILL_PALETTE[2], swatch: PILL_PALETTE[2] },
    { name: "Amarillo solar", hex: PILL_PALETTE[3], swatch: PILL_PALETTE[3] },
    { name: "Verde menta", hex: PILL_PALETTE[4], swatch: PILL_PALETTE[4] },
    { name: "Turquesa Codex", hex: PILL_PALETTE[5], swatch: PILL_PALETTE[5] },
    { name: "Azul cielo", hex: PILL_PALETTE[6], swatch: PILL_PALETTE[6] },
    { name: "Índigo", hex: PILL_PALETTE[7], swatch: PILL_PALETTE[7] },
    { name: "Púrpura", hex: PILL_PALETTE[8], swatch: PILL_PALETTE[8] },
    { name: "Magenta", hex: PILL_PALETTE[9], swatch: PILL_PALETTE[9] },
  ];

  const OUTFIT_ES = {
    auto: "Auto (estacional)",
    none: "Sin accesorio",
    partyHat: "Gorro de fiesta",
    beanie: "Gorro de lana",
    crown: "Corona",
    sunglasses: "Gafas de sol",
    roundGlasses: "Gafas redondas",
    headphones: "Auriculares",
    bow: "Lazo",
    scarf: "Bufanda",
    witchHat: "Sombrero de bruja",
    pumpkin: "Calabaza",
    santaHat: "Gorro navideño",
    bunnyEars: "Orejas de conejo",
  };

  const reducedMotion = () =>
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function sizeHiDpi(canvas, cssW, cssH) {
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const pxW = Math.round(cssW * dpr);
    const pxH = Math.round(cssH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    return dpr;
  }

  function createEngineRunner(canvas, opts) {
    const engine = new BotEngine();
    engine.isMini = Boolean(opts.isMini);
    engine.particleOverhang = opts.overhang ?? 0;
    if (opts.colorHex) engine.bodyColor = hexToRGB(opts.colorHex);
    engine.setState(opts.initialState || "idle", true);
    if (opts.outfit) engine.setOutfit(opts.outfit, false);

    let last = performance.now();
    let rafId = null;
    let visible = true;

    const cssW = opts.cssW;
    const cssH = opts.cssH;
    const drawW = opts.drawW ?? cssW;
    const padX = (cssW - drawW) / 2;

    function tick(now) {
      if (!visible || !canvas.isConnected) {
        rafId = null;
        return;
      }
      const dt = reducedMotion() ? 0.016 : Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;

      if (opts.beforeUpdate) opts.beforeUpdate(engine, dt, now);
      engine.update(dt);

      const ctx = canvas.getContext("2d");
      if (ctx) {
        const dpr = sizeHiDpi(canvas, cssW, cssH);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr, 0, 0, dpr, padX * dpr, 0);
        ctx.save();
        if (opts.dragOffset) {
          ctx.translate(opts.dragOffset.x, opts.dragOffset.y);
        }
        engine.applyDance(ctx, drawW, cssH);
        engine.draw(ctx, drawW, cssH);
        ctx.restore();
      }
      rafId = requestAnimationFrame(tick);
    }

    function start() {
      if (rafId == null && visible) {
        last = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    }

    if ("IntersectionObserver" in window && opts.observeVisibility !== false) {
      const io = new IntersectionObserver(
        (entries) => {
          visible = entries[0]?.isIntersecting ?? true;
          if (visible) start();
        },
        { threshold: 0.02 }
      );
      io.observe(canvas);
    }

    start();
    return engine;
  }

  function initNavBot() {
    const canvas = document.getElementById("nav-nubo-canvas");
    if (!canvas) return null;
    let cursor = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    window.addEventListener(
      "mousemove",
      (ev) => {
        cursor = { x: ev.clientX, y: ev.clientY };
      },
      { passive: true }
    );

    const engine = createEngineRunner(canvas, {
      cssW: 34,
      cssH: 34,
      drawW: 30,
      overhang: 4,
      initialState: "idle",
      observeVisibility: false,
      beforeUpdate(e) {
        const r = canvas.getBoundingClientRect();
        const g = gaze({ x: r.left + r.width / 2, y: r.top + r.height / 2 }, cursor);
        e.lookX = g.lookX;
        e.lookY = g.lookY;
      },
    });

    const brand = canvas.closest(".brand");
    if (brand) {
      brand.addEventListener("mouseenter", () => {
        engine.triggerEmote("happy", 1.1);
      });
    }
    return engine;
  }

  function initNuboCustomizer() {
    const canvas = document.getElementById("customizer-nubo-canvas");
    const swatchContainer = document.getElementById("nubo-swatches");
    const outfitContainer = document.getElementById("nubo-outfits");
    const colorNameEl = document.getElementById("nubo-color-name");
    const outfitNameEl = document.getElementById("nubo-outfit-name");

    if (!canvas || !swatchContainer || !outfitContainer) return null;

    const STAGE_W = 240;
    const STAGE_H = 248;
    const DRAW_W = 142;
    const seasonNow = seasonalOutfit(new Date());

    let selectedOutfit = "auto";
    let dragging = false;
    let dragStart = null;
    let dragOffset = { x: 0, y: 0 };
    let dragVel = { x: 0, y: 0 };
    let pointerInStage = false;
    let pointerPos = { x: 0, y: 0 };
    let hoverTimer = null;
    let lastLove = 0;
    let dizzyRecovery = null;

    const engine = createEngineRunner(canvas, {
      cssW: STAGE_W,
      cssH: STAGE_H,
      drawW: DRAW_W,
      overhang: 68,
      initialState: "idle",
      outfit: seasonNow,
      dragOffset,
      beforeUpdate(e, dt) {
        if (pointerInStage && !dragging) {
          const rect = canvas.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2 + 24;
          const g = gaze({ x: cx, y: cy }, pointerPos);
          e.lookX = g.lookX;
          e.lookY = g.lookY;
        } else if (!dragging) {
          e.lookX *= 0.96;
          e.lookY *= 0.96;
        }
        if (!dragging && (Math.abs(dragOffset.x) > 0.2 || Math.abs(dragOffset.y) > 0.2)) {
          const ax = -140 * dragOffset.x - 16 * dragVel.x;
          const ay = -140 * dragOffset.y - 16 * dragVel.y;
          dragVel.x += ax * dt;
          dragVel.y += ay * dt;
          dragOffset.x += dragVel.x * dt;
          dragOffset.y += dragVel.y * dt;
          e.physDx = Math.max(-1, Math.min(1, -dragVel.x * 0.0025));
          e.physDy = Math.max(-1, Math.min(1, -dragVel.y * 0.0025));
        } else if (!dragging) {
          dragOffset.x = 0;
          dragOffset.y = 0;
          dragVel.x = 0;
          dragVel.y = 0;
        }
      },
    });

    engine.onDizzy = () => {
      engine.setState("dizzy");
      if (dizzyRecovery) window.clearTimeout(dizzyRecovery);
      dizzyRecovery = window.setTimeout(() => {
        dizzyRecovery = null;
        engine.setState("idle");
        engine.triggerEmote("happy", 1.2);
      }, 3300);
    };

    const stageEl = canvas.closest(".nubo-stage") || canvas;
    stageEl.addEventListener("pointerenter", () => {
      pointerInStage = true;
      engine.blink();
      if (hoverTimer) window.clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => {
        hoverTimer = null;
        if (!pointerInStage || dragging || engine.state === "dizzy") return;
        if (performance.now() / 1000 - lastLove < 5) return;
        lastLove = performance.now() / 1000;
        engine.triggerEmote("love", 1.8);
      }, 1600);
    });

    stageEl.addEventListener("pointerleave", () => {
      pointerInStage = false;
      if (hoverTimer) {
        window.clearTimeout(hoverTimer);
        hoverTimer = null;
      }
    });

    window.addEventListener(
      "pointermove",
      (ev) => {
        pointerPos = { x: ev.clientX, y: ev.clientY };
        if (dragStart) {
          const rawDx = ev.clientX - dragStart.x;
          const rawDy = ev.clientY - dragStart.y;
          if (!dragging && Math.hypot(rawDx, rawDy) > 5) {
            dragging = true;
            if (hoverTimer) {
              window.clearTimeout(hoverTimer);
              hoverTimer = null;
            }
          }
          if (dragging) {
            const dx = Math.max(-42, Math.min(42, rawDx));
            const dy = Math.max(-28, Math.min(26, rawDy));
            engine.physDx = Math.max(-1, Math.min(1, -(dx - dragOffset.x) * 0.085));
            engine.physDy = Math.max(-1, Math.min(1, -(dy - dragOffset.y) * 0.085));
            dragOffset.x = dx;
            dragOffset.y = dy;
            engine.lookX = Math.tanh(dx / 35);
            engine.lookY = -Math.tanh(dy / 35);
          }
        }
      },
      { passive: true }
    );

    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      dragStart = { x: ev.clientX, y: ev.clientY };
      dragging = false;
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch (_) {}
    });

    window.addEventListener("pointerup", () => {
      if (!dragStart) return;
      const moved = Math.hypot(dragOffset.x, dragOffset.y);
      dragStart = null;
      if (dragging && moved > 5) {
        dragging = false;
        return;
      }
      dragging = false;
      engine.slap();
    });

    const swatchBtns = [];
    PALETTE_ITEMS.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "swatch-btn";
      btn.style.setProperty("--swatch", item.swatch);
      btn.setAttribute("aria-label", `${item.name}${item.hex ? ` (${item.hex})` : ""}`);
      btn.setAttribute("aria-pressed", idx === 0 ? "true" : "false");
      btn.title = item.name;
      btn.addEventListener("click", () => {
        engine.bodyColor = item.hex ? hexToRGB(item.hex) : null;
        if (stageEl) {
          const glowHex = item.hex || "#8b7cf7";
          stageEl.style.setProperty("--stage-glow", `color-mix(in srgb, ${glowHex} 28%, transparent)`);
        }
        engine.triggerEmote("proud", 1.1);
        swatchBtns.forEach((b, j) => b.setAttribute("aria-pressed", j === idx ? "true" : "false"));
        if (colorNameEl) {
          colorNameEl.textContent = item.hex ? `${item.name} · ${item.hex}` : item.name;
        }
      });
      swatchBtns.push(btn);
      swatchContainer.appendChild(btn);
    });

    const outfitBtns = [];
    OUTFIT_SELECTIONS.forEach((sel) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "outfit-btn outfit-btn--icon";
      const label = OUTFIT_ES[sel] || sel;
      btn.setAttribute("aria-label", label);
      btn.setAttribute("aria-pressed", sel === selectedOutfit ? "true" : "false");
      btn.title = sel === "auto" ? `Auto (estacional · ahora: ${OUTFIT_ES[seasonNow]})` : label;

      const iconCanvas = document.createElement("canvas");
      const dpr = sizeHiDpi(iconCanvas, 28, 28);
      iconCanvas.style.width = "28px";
      iconCanvas.style.height = "28px";
      const ictx = iconCanvas.getContext("2d");
      if (ictx) {
        ictx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawWardrobeIcon(ictx, 28, sel, seasonNow, "AUTO");
      }

      const span = document.createElement("span");
      span.textContent = label;
      btn.append(iconCanvas, span);

      btn.addEventListener("mouseenter", () => {
        const preview = sel === "auto" ? seasonNow : sel;
        engine.setOutfit(preview, true);
        if (outfitNameEl) {
          outfitNameEl.textContent =
            sel === "auto" ? `Vista previa: Auto (${OUTFIT_ES[seasonNow]})` : `Vista previa: ${label}`;
        }
      });

      btn.addEventListener("mouseleave", () => {
        const active = selectedOutfit === "auto" ? seasonNow : selectedOutfit;
        engine.setOutfit(active, true);
        if (outfitNameEl) {
          outfitNameEl.textContent =
            selectedOutfit === "auto"
              ? `Auto (estacional · ahora: ${OUTFIT_ES[seasonNow]})`
              : OUTFIT_ES[selectedOutfit];
        }
      });

      btn.addEventListener("click", () => {
        selectedOutfit = sel;
        const resolved = sel === "auto" ? seasonNow : sel;
        engine.setOutfit(resolved, true);
        engine.triggerEmote("proud", 1.0);
        outfitBtns.forEach((b) => b.setAttribute("aria-pressed", b === btn ? "true" : "false"));
        if (outfitNameEl) {
          outfitNameEl.textContent =
            sel === "auto" ? `Auto (estacional · ahora: ${OUTFIT_ES[seasonNow]})` : label;
        }
      });

      outfitBtns.push(btn);
      outfitContainer.appendChild(btn);
    });

    if (colorNameEl) colorNameEl.textContent = PALETTE_ITEMS[0].name;
    if (outfitNameEl) outfitNameEl.textContent = `Auto (estacional · ahora: ${OUTFIT_ES[seasonNow]})`;

    return engine;
  }

  function initIntegrationBots() {
    document.querySelectorAll("canvas[data-mini-bot-color]").forEach((canvas) => {
      const hex = canvas.getAttribute("data-mini-bot-color");
      const st = canvas.getAttribute("data-mini-bot-state") || "idle";
      createEngineRunner(canvas, {
        cssW: 26,
        cssH: 26,
        drawW: 22,
        overhang: 4,
        isMini: true,
        colorHex: hex,
        initialState: st,
      });
    });
  }

  window.NuboBots = {
    init() {
      initNavBot();
      initNuboCustomizer();
      initIntegrationBots();
    },
  };
})();
