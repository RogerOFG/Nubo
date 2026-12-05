// Build script for Nubo's real browser simulator bundles inside docs/js/compiled/
// Uses ../node_modules/esbuild directly without touching package.json or anything outside docs/.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, "node_modules", "esbuild"));

const OUT_DIR = path.join(__dirname, "js", "compiled");
fs.mkdirSync(OUT_DIR, { recursive: true });

/** Strips all languages except "es" and "en" from src/i18n JSON catalogs. */
const i18nStripPlugin = {
  name: "nubo-i18n-strip",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]i18n[\\/](strings|extra)\.json$/ }, async (args) => {
      const raw = await fs.promises.readFile(args.path, "utf8");
      const parsed = JSON.parse(raw);
      const strippedStrings = {};
      if (parsed && parsed.strings && typeof parsed.strings === "object") {
        for (const [key, entry] of Object.entries(parsed.strings)) {
          if (entry && typeof entry === "object" && "es" in entry) {
            strippedStrings[key] = { es: entry.es };
          }
        }
      }
      const out = {
        ...(Array.isArray(parsed.languages) ? { languages: ["en", "es"] } : {}),
        strings: strippedStrings,
      };
      return {
        contents: JSON.stringify(out),
        loader: "json",
      };
    });
  },
};

async function run() {
  const shared = {
    bundle: true,
    minify: true,
    sourcemap: false,
    target: ["es2020"],
    format: "iife",
    plugins: [i18nStripPlugin],
    logLevel: "info",
  };

  await esbuild.build({
    ...shared,
    entryPoints: [path.join(__dirname, "sim", "nubo-engine-entry.ts")],
    outfile: path.join(OUT_DIR, "nubo-engine.js"),
    globalName: "NuboRealEngine",
  });

  await esbuild.build({
    ...shared,
    entryPoints: [path.join(__dirname, "sim", "island-sim-entry.ts")],
    outfile: path.join(OUT_DIR, "island-sim.js"),
    define: {
      "import.meta.env.DEV": "true",
      "import.meta.env.NUBO_SIMULATOR": "true",
    },
  });

  for (const file of ["nubo-engine.js", "island-sim.js", "island-sim.css"]) {
    const full = path.join(OUT_DIR, file);
    if (fs.existsSync(full)) {
      const kb = (fs.statSync(full).size / 1024).toFixed(1);
      console.log(`Built ${path.relative(ROOT, full)} (${kb} KB)`);
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
