// Accessible screenshot gallery with honest placeholder separation
(function () {
  "use strict";

  const SLIDES = [
    {
      id: "top",
      title: "Isla superior expandida",
      caption: "Espacio reservado para captura real de Nubo anclado en la parte superior de Windows.",
      placeholder: "assets/placeholders/placeholder-top.svg",
      realFile: "screenshot-top.png",
      alt: "Espacio reservado para captura real screenshot-top.png (isla superior)",
    },
    {
      id: "side",
      title: "Isla en borde lateral",
      caption: "Espacio reservado para captura real de la vista vertical adaptada al borde izquierdo o derecho.",
      placeholder: "assets/placeholders/placeholder-side.svg",
      realFile: "screenshot-side.png",
      alt: "Espacio reservado para captura real screenshot-side.png (isla lateral)",
    },
    {
      id: "lyrics",
      title: "Spotify y letras LRCLIB",
      caption: "Espacio reservado para captura real del reproductor de Spotify con letras sincronizadas.",
      placeholder: "assets/placeholders/placeholder-lyrics.svg",
      realFile: "screenshot-lyrics.png",
      alt: "Espacio reservado para captura real screenshot-lyrics.png (Spotify y letras)",
    },
    {
      id: "tasks",
      title: "Tareas, notas y textos rápidos",
      caption: "Espacio reservado para captura real de recordatorios programados, notas y copia en un clic.",
      placeholder: "assets/placeholders/placeholder-tasks.svg",
      realFile: "screenshot-tasks.png",
      alt: "Espacio reservado para captura real screenshot-tasks.png (tareas y notas)",
    },
  ];

  function initGallery(availableScreenshots) {
    const mainImg = document.getElementById("gallery-main-img");
    const mainTitle = document.getElementById("gallery-main-title");
    const mainCaption = document.getElementById("gallery-main-caption");
    const mainBadge = document.getElementById("gallery-main-badge");
    const mainFile = document.getElementById("gallery-main-file");
    const counterEl = document.getElementById("gallery-counter");
    const prevBtn = document.getElementById("gallery-prev");
    const nextBtn = document.getElementById("gallery-next");
    const thumbs = Array.from(document.querySelectorAll(".gallery-thumb"));

    if (!mainImg || !thumbs.length) return;

    let currentIndex = 0;
    const avail = availableScreenshots || new Set();
    const published = SLIDES.map((slide, index) => index).filter((index) => avail.has(SLIDES[index].realFile));
    if (!published.length) return;
    document.getElementById("galeria")?.removeAttribute("hidden");
    document.querySelectorAll('a[href="#galeria"]').forEach((link) => link.removeAttribute("hidden"));
    thumbs.forEach((thumb, index) => { thumb.hidden = !published.includes(index); });

    function render(index) {
      currentIndex = (index + published.length) % published.length;
      const selectedIndex = published[currentIndex];
      const slide = SLIDES[selectedIndex];
      const hasReal = avail.has(slide.realFile);

      mainImg.src = hasReal ? `assets/screenshots/${slide.realFile}` : slide.placeholder;
      mainImg.alt = hasReal ? `${slide.title} — captura real de Nubo` : slide.alt;

      if (mainTitle) mainTitle.textContent = slide.title;
      if (mainCaption) {
        mainCaption.textContent = hasReal
          ? "Captura de Nubo para Windows."
          : slide.caption;
      }
      if (mainBadge) {
        mainBadge.textContent = hasReal ? "CAPTURA REAL" : "ESPACIO RESERVADO · PLACEHOLDER";
        mainBadge.classList.toggle("is-real", hasReal);
      }
      if (mainFile) mainFile.hidden = true;
      if (counterEl) counterEl.textContent = `${currentIndex + 1} / ${published.length}`;

      thumbs.forEach((btn, idx) => {
        const selected = idx === selectedIndex;
        btn.setAttribute("aria-selected", selected ? "true" : "false");
        btn.setAttribute("tabindex", selected ? "0" : "-1");
        const thumbImg = btn.querySelector("img");
        const thumbSlide = SLIDES[idx];
        if (thumbImg && thumbSlide) {
          const thumbReal = avail.has(thumbSlide.realFile);
          thumbImg.src = thumbReal ? `assets/screenshots/${thumbSlide.realFile}` : thumbSlide.placeholder;
        }
      });
    }

    if (prevBtn) prevBtn.addEventListener("click", () => render(currentIndex - 1));
    if (nextBtn) nextBtn.addEventListener("click", () => render(currentIndex + 1));

    thumbs.forEach((btn, idx) => {
      const position = published.indexOf(idx);
      if (position < 0) return;
      btn.addEventListener("click", () => render(position));
      btn.addEventListener("keydown", (ev) => {
        let next = null;
        if (ev.key === "ArrowRight") next = (position + 1) % published.length;
        else if (ev.key === "ArrowLeft") next = (position - 1 + published.length) % published.length;
        else if (ev.key === "Home") next = 0;
        else if (ev.key === "End") next = published.length - 1;
        if (next !== null) {
          ev.preventDefault();
          thumbs[published[next]].focus();
          render(next);
        }
      });
    });

    render(0);
  }

  window.NuboGallery = { init: initGallery };
})();
