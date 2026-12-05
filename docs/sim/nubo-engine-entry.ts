// Entry point compiled to docs/js/compiled/nubo-engine.js
// Exports Nubo's REAL BotEngine, outfits, wardrobe, palette, desktop logic, and Spanish i18n.

export { BotEngine, BOT_STATES, STATE_SOUND, hexToRGB, danceTransform, stepDanceLevel } from "../../src/nubo/engine";
export { drawWardrobeIcon, makeHead, drawOutfitBehind, drawOutfitFront } from "../../src/nubo/outfits";
export {
  OUTFIT_SELECTIONS, OUTFIT_KEYS, OUTFIT_LABELS, WARDROBE_STRINGS,
  resolveOutfit, seasonalOutfit, SeasonCache, wardrobeHeader,
} from "../../src/nubo/wardrobe";
export { PILL_PALETTE, normalizeHex, pillColor } from "../../src/core/pill-colors";
export { PILL_CATALOG, PILL_CATEGORIES, availablePills, pillDefinition } from "../../src/core/pills";
export { gaze, isOverBody, lookOrigin, PANEL_SIZE, DOUBLE_CLICK_MS, DRAG_THRESHOLD } from "../../src/nubo/desktop-logic";
export { setLanguage, language, t } from "../../src/i18n/i18n";

import { setLanguage } from "../../src/i18n/i18n";
setLanguage("es");
