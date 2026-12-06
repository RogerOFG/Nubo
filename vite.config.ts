import { defineConfig, type Plugin } from "vite";
import { existsSync, mkdirSync, readdirSync, copyFileSync, createReadStream } from "node:fs";
import { resolve, join, extname } from "node:path";
import { localeSources } from "./scripts/locales.mjs";

function interfaceLocales(): Plugin {
  let catalog = localeSources(__dirname);
  return {
    name: "nubo-interface-locales",
    resolveId(id) {
      return catalog.sources.has(id) ? "\0" + id : undefined;
    },
    load(id) {
      const source = id.startsWith("\0") && catalog.sources.get(id.slice(1));
      if (!source) return;
      for (const path of catalog.paths) this.addWatchFile(path);
      return source;
    },
    handleHotUpdate({ file, server }) {
      if (!catalog.paths.includes(resolve(file))) return;
      catalog = localeSources(__dirname);
      for (const id of catalog.sources.keys()) {
        const module = server.moduleGraph.getModuleById("\0" + id);
        if (module) server.moduleGraph.invalidateModule(module);
      }
      server.ws.send({ type: "full-reload" });
      return [];
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────────
// THE one and only place the shared sound folder is declared.
// The Mac app's sound folder when this copy sits inside the whole repository;
// otherwise `./sounds`, where your own .wav files go (see sounds/README.md). A
// build without sounds works, only silent.
const MAC_SOUNDS = resolve(__dirname, "../NotchBuddy/Resources/sounds");
export const SOUNDS_DIR = existsSync(MAC_SOUNDS) ? MAC_SOUNDS : resolve(__dirname, "sounds");
// ───────────────────────────────────────────────────────────────────────────────

/**
 * Serves SOUNDS_DIR at /sounds/*.wav in dev, and copies it into dist/sounds on build.
 * Keeps the WAVs out of windows/ while still shipping them inside the installer.
 */
function sharedSounds(): Plugin {
  const prefix = "/sounds/";
  return {
    name: "nubo-shared-sounds",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith(prefix)) return next();
        const name = decodeURIComponent(req.url.slice(prefix.length).split("?")[0]);
        if (name.includes("/") || name.includes("\\") || extname(name) !== ".wav") return next();
        const file = join(SOUNDS_DIR, name);
        if (!existsSync(file)) return next();
        res.setHeader("Content-Type", "audio/wav");
        createReadStream(file).pipe(res);
      });
    },
    closeBundle() {
      const out = resolve(__dirname, "dist/sounds");
      if (!existsSync(SOUNDS_DIR)) {
        this.warn(`sounds not found at ${SOUNDS_DIR} — the build will ship without audio`);
        return;
      }
      mkdirSync(out, { recursive: true });
      for (const f of readdirSync(SOUNDS_DIR)) {
        if (extname(f) === ".wav") copyFileSync(join(SOUNDS_DIR, f), join(out, f));
      }
    },
  };
}

export default defineConfig({
  plugins: [interfaceLocales(), sharedSounds()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    // Cargo writes and locks files under target/ while Vite starts; watching them
    // crashes Vite on Windows with EBUSY. Tauri watches src-tauri/ itself.
    watch: { ignored: ["**/target/**", "**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "chrome110",
    minify: "esbuild",
    sourcemap: false,
    emptyOutDir: true,
    rollupOptions: {
      input: {
        island: resolve(__dirname, "index.html"),
        settings: resolve(__dirname, "settings.html"),
        nubo: resolve(__dirname, "nubo.html"),
        pill: resolve(__dirname, "pill.html"),
      },
    },
  },
});
