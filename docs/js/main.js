// Main application shell: mobile nav drawer, FAQ accordion, scroll reveal,
// card spotlights, and progressive screenshot manifest loader.
(function () {
  "use strict";

  const english = document.documentElement.lang === "en";

  const reducedMotion = () =>
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function initMobileNav() {
    const toggle = document.getElementById("nav-toggle");
    const drawer = document.getElementById("mobile-drawer");
    if (!toggle || !drawer) return;

    function setOpen(open) {
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", english
        ? (open ? "Close navigation menu" : "Open navigation menu")
        : (open ? "Cerrar menú de navegación" : "Abrir menú de navegación"));
      drawer.classList.toggle("is-open", open);
      drawer.setAttribute("aria-hidden", open ? "false" : "true");
    }

    toggle.addEventListener("click", () => {
      const isOpen = toggle.getAttribute("aria-expanded") === "true";
      setOpen(!isOpen);
    });

    drawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => setOpen(false));
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && toggle.getAttribute("aria-expanded") === "true") {
        setOpen(false);
        toggle.focus();
      }
    });
  }

  function initFaq() {
    const triggers = document.querySelectorAll(".faq-trigger");
    triggers.forEach((btn) => {
      btn.addEventListener("click", () => {
        const expanded = btn.getAttribute("aria-expanded") === "true";
        const panelId = btn.getAttribute("aria-controls");
        const panel = panelId ? document.getElementById(panelId) : null;
        btn.setAttribute("aria-expanded", expanded ? "false" : "true");
        if (panel) panel.hidden = expanded;
      });
    });
  }

  function initScrollReveal() {
    const items = document.querySelectorAll(".reveal");
    if (!items.length) return;
    if (reducedMotion() || !("IntersectionObserver" in window)) {
      items.forEach((el) => el.classList.add("is-visible"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: "0px 0px -30px 0px" }
    );
    items.forEach((el) => io.observe(el));
  }

  function initCardSpotlights() {
    if (reducedMotion()) return;
    if (window.matchMedia && !window.matchMedia("(hover: hover)").matches) return;
    document.querySelectorAll(".card").forEach((card) => {
      card.addEventListener(
        "pointermove",
        (ev) => {
          const r = card.getBoundingClientRect();
          card.style.setProperty("--mx", `${Math.round(ev.clientX - r.left)}px`);
          card.style.setProperty("--my", `${Math.round(ev.clientY - r.top)}px`);
        },
        { passive: true }
      );
    });
  }

  async function loadScreenshotManifest() {
    if (window.location.protocol === "file:") return new Set();
    try {
      const res = await fetch("assets/screenshots/manifest.json", { cache: "no-store" });
      if (!res.ok) return new Set();
      const data = await res.json();
      if (data && Array.isArray(data.available)) {
        return new Set(data.available.filter((item) => typeof item === "string"));
      }
    } catch (_) {
      // Keep live simulator / honest placeholders if manifest cannot be read
    }
    return new Set();
  }

  function applyHeroScreenshot(available) {
    if (!available.has("screenshot-hero.png")) return;
    const simContainer = document.getElementById("hero-sim-container");
    const realCapture = document.getElementById("hero-real-capture");
    const heroImg = document.getElementById("hero-capture-img");
    if (heroImg) {
      heroImg.src = "assets/screenshots/screenshot-hero.png";
      heroImg.alt = english ? "Nubo on the Windows desktop" : "Nubo en el escritorio de Windows";
    }
    if (simContainer && !simContainer.querySelector("iframe")) simContainer.hidden = true;
    if (realCapture) realCapture.hidden = false;
  }

  function applyScreenshotGrid(available) {
    const grid = document.querySelector("[data-screenshot-grid]");
    if (!grid) return;
    for (const card of grid.querySelectorAll("[data-screenshot]")) {
      const file = card.dataset.screenshot;
      if (!available.has(file)) continue;
      card.querySelector("img").src = `assets/screenshots/${file}`;
      card.hidden = false;
      grid.closest("section").hidden = false;
    }
  }

  async function boot() {
    initMobileNav();
    initFaq();
    initScrollReveal();
    initCardSpotlights();

    if (window.NuboBots) {
      window.NuboBots.init();
    }

    const available = await loadScreenshotManifest();
    applyHeroScreenshot(available);
    applyScreenshotGrid(available);

    if (window.NuboIslandDemo) {
      window.NuboIslandDemo.init(available);
    }
    if (window.NuboGallery) {
      window.NuboGallery.init(available);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
