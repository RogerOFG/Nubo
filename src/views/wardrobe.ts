// Wardrobe view — port of WardrobeView (IslandViewContent.swift). Opened with a
// right-click on Nubo or from the tray menu. Resting the pointer on a button
// tries the outfit on Nubo; a click keeps it.

import { h } from "./dom";
import { pillDefinition } from "../core/pills";
import { State } from "../core/state";
import { drawWardrobeIcon } from "../nubo/outfits";
import {
  DEFAULT_OUTFIT, OUTFIT_KEYS, OUTFIT_SELECTIONS, WARDROBE_STRINGS, resolveOutfit, seasonalOutfit,
  wardrobeHeader, type Outfit, type OutfitSelection,
} from "../nubo/wardrobe";
import type { ViewActions, ViewHost } from "./views";
import { language, tl } from "../i18n/i18n";

const ICON = 28;

export function buildWardrobe(actions: ViewActions): ViewHost {
  const note = h("span", { class: "wardrobe-note" });
  const character = h("select", { class: "wardrobe-character", "aria-label": tl("Character") });
  character.addEventListener("change", () => actions.setWardrobePill(character.value));
  const grid = h("div", { class: "wardrobe-grid" });
  const el = h(
    "div",
    { class: "view wardrobe" },
    h(
      "div",
      { class: "card" },
      h(
        "div",
        { class: "stack wardrobe-stack" },
        h("div", { class: "wardrobe-head" }, h("span", { class: "wardrobe-title", text: tl("Wardrobe") }), character, note),
        grid,
      ),
    ),
  );

  let hovered: OutfitSelection | null = null;
  let drawnSeason: Outfit | null = null;
  let drawnLanguage = language();
  let drawnDpr = 0;
  let characterOptions = "";
  const items = new Map<OutfitSelection, { button: HTMLButtonElement; canvas: HTMLCanvasElement }>();

  const updateNote = () => {
    const pillId = State.wardrobeTask?.id;
    note.textContent = wardrobeHeader(hovered, pillId ? State.outfitFor(pillId) : DEFAULT_OUTFIT, new Date());
    note.title = note.textContent;
  };

  for (const sel of OUTFIT_SELECTIONS) {
    const canvas = h("canvas");
    const button = h(
      "button",
      { class: "wardrobe-item", title: tl(OUTFIT_KEYS[sel]), "aria-label": tl(OUTFIT_KEYS[sel]) },
      canvas,
    );
    button.addEventListener("mouseenter", () => {
      hovered = sel;
      actions.previewOutfit(resolveOutfit(sel, new Date()));
      updateNote();
    });
    button.addEventListener("mouseleave", () => {
      if (hovered !== sel) return;
      hovered = null;
      actions.previewOutfit(null);
      updateNote();
    });
    button.addEventListener("click", () => actions.chooseOutfit(sel));
    items.set(sel, { button, canvas });
    grid.append(button);
  }

  /** Icons are drawn once; only "auto" changes, with the season and its badge's language. */
  const drawIcons = () => {
    const season = seasonalOutfit(new Date());
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (season === drawnSeason && drawnLanguage === language() && drawnDpr === dpr) return;
    // On a monitor of another scale every icon is drawn again, sharp and whole.
    const first = drawnSeason == null || drawnDpr !== dpr;
    drawnSeason = season;
    drawnLanguage = language();
    drawnDpr = dpr;
    for (const [sel, { canvas }] of items) {
      if (!first && sel !== "auto") continue;
      canvas.width = Math.round(ICON * dpr);
      canvas.height = Math.round(ICON * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawWardrobeIcon(ctx, ICON, sel, season, WARDROBE_STRINGS.autoBadge);
    }
  };

  return {
    el,
    sync() {
      drawIcons();
      const pillId = State.wardrobeTask?.id ?? null;
      if (State.wardrobePillId !== pillId) State.selectWardrobePill(pillId);
      if (!pillId || State.previewFor(pillId) == null) hovered = null;
      const options = State.tasks.map((task) => [task.id, pillDefinition(task.id)?.name ?? task.name] as const);
      const key = JSON.stringify(options);
      if (key !== characterOptions) {
        characterOptions = key;
        character.replaceChildren(...options.map(([id, name]) => h("option", { value: id, text: name })));
      }
      if (character.value !== pillId) character.value = pillId ?? "";
      const current = pillId ? State.outfitFor(pillId) : null;
      for (const [sel, { button }] of items) {
        const selected = sel === current;
        button.disabled = !pillId;
        button.classList.toggle("on", selected);
        button.setAttribute("aria-pressed", String(selected));
      }
      updateNote();
    },
  };
}
