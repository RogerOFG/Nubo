import { readFileSync } from "node:fs";
import { join } from "node:path";

export const LOCALE_MODULE = "virtual:nubo-locales";
export const LOCALE_PREFIX = "virtual:nubo-locale:";

export function localeSources(root, include) {
  const paths = ["strings.json", "extra.json"].map((file) => join(root, "src", "i18n", file));
  const [mac, extra] = paths.map((file) => JSON.parse(readFileSync(file, "utf8")));
  const table = { ...mac.strings, ...extra.strings };
  const codes = mac.languages.filter((code) => code !== "en" && (!include || include.includes(code)));
  const sources = new Map();
  for (const code of codes) {
    const entries = Object.fromEntries(Object.entries(table)
      .filter(([, value]) => value[code] != null)
      .map(([key, value]) => [key, value[code]]));
    sources.set(LOCALE_PREFIX + code, `export default ${JSON.stringify(entries)};`);
  }
  const englishPlurals = Object.fromEntries(Object.entries(table)
    .filter(([, value]) => value.en && typeof value.en === "object")
    .map(([key, value]) => [key, value.en]));
  const loaders = codes.map((code) =>
    `${JSON.stringify(code)}: () => import(${JSON.stringify(LOCALE_PREFIX + code)})`).join(", ");
  sources.set(LOCALE_MODULE,
    `export const loaders = {${loaders}}; export const englishPlurals = ${JSON.stringify(englishPlurals)};`);
  return { paths, sources };
}
