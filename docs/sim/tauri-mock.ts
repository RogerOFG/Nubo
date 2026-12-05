// Rich in-browser Tauri v2 mock for Nubo's live landing-page simulator.
// Provides realistic Spanish developer mock data, zero 404 audio errors,
// multi-window event routing (island <-> desktop nubo), and scenario triggers.

import type { TodoData } from "../../src/core/todos";
import type { Snippet } from "../../src/core/snippets";
import type { SpotifyState } from "../../src/core/spotify";
import type { IslandEdge } from "../../src/core/dock";

export const simLanguage = new URLSearchParams(location.search).get("lang") === "en" ? "en" : "es";

const SOUND_NAMES = [
  "peek", "open", "close", "hover", "blip", "slap", "annoyed", "dizzy", "greet",
  "work", "finish", "error", "approval", "question", "approve", "gulp", "tick",
  "send", "love", "pop", "proud", "wink", "yawn", "attach", "think", "search",
  "rate", "sleep", "greeting",
] as const;

function localDayStr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

type EventRecord = {
  id: number;
  event: string;
  target: string | null;
  fn: (payload: { event: string; id: number; payload: unknown }) => void;
};

const listeners = new Map<number, EventRecord>();
let nextCbId = 1;
let nextListenerId = 1;

function createSilentWavBuffer(): ArrayBuffer {
  // Valid 46-byte 16-bit mono 22050 Hz PCM WAV (1 silent sample)
  const buf = new ArrayBuffer(46);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 38, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, 22050, true);
  view.setUint32(28, 44100, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, 2, true);
  view.setInt16(44, 0, true);
  return buf;
}

const SILENT_WAV = createSilentWavBuffer();

function makeCoverSvgDataUrl(title: string, c1: string, c2: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
    </defs>
    <rect width="128" height="128" rx="22" fill="url(#g)"/>
    <circle cx="64" cy="56" r="24" fill="rgba(255,255,255,0.16)"/>
    <path d="M56 44v26a8 8 0 1 1-4-7V46l20-5v21a8 8 0 1 1-4-7V41z" fill="#fff" opacity="0.92"/>
    <text x="64" y="106" text-anchor="middle" fill="rgba(255,255,255,0.88)" font-family="system-ui,Segoe UI,sans-serif" font-size="11" font-weight="600">${title}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

interface MockTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  artUrl: string;
  artDataUrl: string;
  lrc: string;
}

const TRACKS: MockTrack[] = [
  {
    id: "spotify:track:nubo-midnight-flow",
    title: "Nubo Midnight Flow",
    artist: "Lofi Code",
    album: "Windows 11 Sessions",
    duration: 184,
    artUrl: "nubo://cover/1",
    artDataUrl: makeCoverSvgDataUrl("MIDNIGHT", "#1DB954", "#0E4429"),
    lrc: [
      "[00:00.00] Luces tenues sobre el monitor",
      "[00:04.50] La isla espera arriba sin estorbar",
      "[00:09.00] Cada línea compila en calma total",
      "[00:13.50] Nubo vigila el ritmo al programar",
      "[00:18.00] Letras que fluyen al compás de tu voz",
      "[00:22.50] Un pequeño respiro antes del próximo commit",
      "[00:27.00] Todo en tu equipo, privado y local",
      "[00:31.50] Seguimos creando sin perder el foco",
      "[00:36.00] Luces tenues sobre el monitor",
      "[00:40.50] La isla espera arriba sin estorbar",
      "[00:45.00] Cada línea compila en calma total",
      "[00:49.50] Nubo vigila el ritmo al programar",
    ].join("\n"),
  },
  {
    id: "spotify:track:luz-de-neon",
    title: "Brisa en Windows 11",
    artist: "Sintetizador Sur",
    album: "Grafito Nocturno",
    duration: 210,
    artUrl: "nubo://cover/2",
    artDataUrl: makeCoverSvgDataUrl("GRAFITO", "#8B7CF7", "#1D1F23"),
    lrc: [
      "[00:00.00] Ventanas abiertas en la madrugada",
      "[00:05.00] El terminal responde con precisión",
      "[00:10.00] Acordes suaves cruzan la pantalla",
      "[00:15.00] Sin distracciones, solo inspiración",
      "[00:20.00] Un clic basta para continuar",
      "[00:25.00] Ventanas abiertas en la madrugada",
    ].join("\n"),
  },
  {
    id: "spotify:track:compilando-suenos",
    title: "Compilando en Silencio",
    artist: "Cloud Nine",
    album: "Isla Activa",
    duration: 162,
    artUrl: "nubo://cover/3",
    artDataUrl: makeCoverSvgDataUrl("CLOUD", "#38BDF8", "#1E293B"),
    lrc: [
      "[00:00.00] Silencio limpio en el escritorio",
      "[00:04.50] Pequeñas notas flotan al compás",
      "[00:09.00] Todo encaja en su lugar exacto",
      "[00:13.50] Listo para el último despliegue",
    ].join("\n"),
  },
];

let trackIdx = 0;

function makeSpotifyState(playing = true, pos = 6): SpotifyState {
  const tr = TRACKS[trackIdx];
  return {
    running: true,
    installed: true,
    track: {
      id: tr.id,
      title: tr.title,
      artist: tr.artist,
      album: tr.album,
      duration: tr.duration,
      artUrl: tr.artUrl,
    },
    playing,
    position: pos,
    positionAt: Date.now(),
    shuffle: false,
    repeat: false,
    volume: 72,
  };
}

let spotifyState = makeSpotifyState(true, 5);

const todayStr = localDayStr(new Date());

let todoData: TodoData = {
  tasks: [
    {
      id: "t1",
      title: "Revisar PR #42 de la isla lateral",
      time: "16:30",
      daily: false,
      doneDay: "",
      notifiedDay: "",
    },
    {
      id: "t2",
      title: "Standup diario del equipo",
      time: "10:00",
      daily: true,
      doneDay: todayStr,
      notifiedDay: "",
    },
    {
      id: "t3",
      title: "Verificar hash SHA-256 del paquete MSIX",
      time: "",
      daily: false,
      doneDay: "",
      notifiedDay: "",
    },
    {
      id: "t4",
      title: "Probar letras LRCLIB en modo compacto",
      time: "",
      daily: false,
      doneDay: "",
      notifiedDay: "",
    },
  ],
  notes: [
    {
      id: "n1",
      title: "Atajos rápidos",
      text: "Clic derecho sobre Nubo abre el Armario. Doble clic en el escritorio lo devuelve a la isla.",
    },
    {
      id: "n2",
      title: "Checklist v0.5.14",
      text: "Comprobar bordes superior, derecho, inferior e izquierdo + uso de Claude y Codex.",
    },
  ],
};

let snippetsData: Snippet[] = [
  { id: "s1", label: "Saludo PR", text: "¡Gracias por el PR! Probado en Windows 11 y funcionando perfecto." },
  { id: "s2", label: "SHA-256", text: "Get-FileHash .\\Nubo-setup.exe -Algorithm SHA256" },
  { id: "s3", label: "Prompt revisión", text: "Revisa el diff de src/island/island.ts y ejecuta npm test." },
  { id: "s4", label: "Soporte", text: "Adjunto los logs locales de %LOCALAPPDATA%\\Nubo para revisarlo." },
];

const mockSettings = {
  soundEnabled: false,
  soundVolume: 0.12,
  autoCloseInterval: 25,
  compactIdleSeconds: 120,
  closedOpacity: 100,
  openOnHover: true,
  alertsFromAllPills: true,
  showClock: true,
  closedIsland: "nubo",
  absenceInterval: 180,
  activeIntegrations: [
    "agent_codex",
    "agent_claude-desktop",
    "integration_spotify",
    "integration_github",
  ],
  mainPill: "integration_claude",
  screen: "primary",
  islandDock: { edge: "top" as IslandEdge, offset: 0.5 },
  autostart: false,
  hooksInstalled: true,
  model: "claude-opus-5",
  showPlanInNotch: true,
  showPlanInCompactIsland: true,
  planRelayInstalled: true,
  showCodexPlanInNotch: true,
  chatProvider: "anthropic",
  chatModels: { anthropic: "claude-opus-5", ollama: "qwen2.5-coder:14b", openai: "gpt-4.1" },
  chatSubscriptions: { anthropic: true },
  ollamaUrl: "http://127.0.0.1:11434",
  lmstudioUrl: "",
  customUrl: "",
  shortcuts: {},
  nuboOutfit: "auto",
  pillOutfits: {
    integration_claude: "auto",
    agent_codex: "headphones",
    integration_spotify: "sunglasses",
    integration_github: "crown",
  },
  pillColors: {},
  language: simLanguage,
  launchTerminal: "windows-terminal",
};

const listenersByEvent = (event: string, targetLabel?: string | null) => {
  const out: EventRecord[] = [];
  for (const rec of listeners.values()) {
    if (rec.event !== event) continue;
    if (targetLabel && rec.target && rec.target !== targetLabel) continue;
    out.push(rec);
  }
  return out;
};

export function emitEvent(event: string, payload: unknown, targetLabel?: string | null) {
  for (const rec of listenersByEvent(event, targetLabel)) {
    try {
      rec.fn({ event, id: rec.id, payload });
    } catch (err) {
      console.error(`[nubo-sim] listener error for ${event}`, err);
    }
  }
}

function positionSpotify(nowMs: number): number {
  const tr = TRACKS[trackIdx];
  if (!spotifyState.playing) return spotifyState.position;
  const elapsed = Math.max(0, (nowMs - spotifyState.positionAt) / 1000);
  const p = (spotifyState.position + elapsed) % tr.duration;
  return p;
}

// Keep lyricsView enabled in localStorage by default in the sandbox if unset
try {
  if (localStorage.getItem("nubo.lyricsView") === null) {
    localStorage.setItem("nubo.lyricsView", "1");
  }
} catch {
  /* ignore */
}

// Desktop Nubo bridge hooks (registered by island-sim-entry.ts)
export interface DesktopBridgeDelegate {
  flyOut(anywhere: boolean): Promise<boolean>;
  flyHome(forget: boolean): Promise<boolean>;
  pickUp(x: number, y: number): Promise<boolean>;
  setAsleep(asleep: boolean): void;
  dragBegin(): [number, number] | null;
  dragMove(x: number, y: number): void;
  dragEnd(x: number, y: number): void;
  getInfo(): { mode: "window"; onDesktop: boolean };
}

let desktopDelegate: DesktopBridgeDelegate | null = null;
export function registerDesktopDelegate(d: DesktopBridgeDelegate) {
  desktopDelegate = d;
}

export interface IslandMoveDelegate {
  beginMove(x: number, y: number): Promise<boolean>;
  center(animate: boolean): void;
  cancel(): void;
}
let islandMoveDelegate: IslandMoveDelegate | null = null;
export function registerIslandMoveDelegate(d: IslandMoveDelegate) {
  islandMoveDelegate = d;
}

export const MockState = {
  get settings() { return mockSettings; },
  get spotifyState() { return spotifyState; },
  get currentTrack() { return TRACKS[trackIdx]; },
  setSpotifyPlaying(playing: boolean) {
    const now = Date.now();
    spotifyState = {
      ...spotifyState,
      playing,
      position: positionSpotify(now),
      positionAt: now,
    };
    emitEvent("spotify", spotifyState);
    emitEvent("spotify-artwork", {
      artUrl: TRACKS[trackIdx].artUrl,
      dataUrl: TRACKS[trackIdx].artDataUrl,
    });
  },
  refreshSpotify() {
    emitEvent("spotify", spotifyState);
    emitEvent("spotify-artwork", {
      artUrl: TRACKS[trackIdx].artUrl,
      dataUrl: TRACKS[trackIdx].artDataUrl,
    });
  },
  emitGitHubIntegration() {
    const now = Date.now();
    emitEvent("integration", {
      id: "integration_github",
      error: null,
      event: null,
      data: {
        login: "RogerOFG",
        stats: { totalRepos: 18, totalStars: 428 },
        pulse: {
          login: "RogerOFG",
          fetchedAt: now,
          myPRs: [
            {
              id: "RogerOFG/Nubo#142",
              title: "Mejorar dock lateral y animaciones de vestuario",
              url: "https://github.com/RogerOFG/Nubo/pull/142",
              repo: "RogerOFG/Nubo",
              number: 142,
              isDraft: false,
              ci: "success",
              review: "approved",
              headSha: "8a4f2c1",
            },
            {
              id: "RogerOFG/Nubo#145",
              title: "Soporte MSIX y flujo de verificación",
              url: "https://github.com/RogerOFG/Nubo/pull/145",
              repo: "RogerOFG/Nubo",
              number: 145,
              isDraft: true,
              ci: "pending",
              review: "pending",
              headSha: "19de0ab",
            },
          ],
          toReview: [
            {
              id: "RogerOFG/Nubo#139",
              title: "Sincronización LRCLIB en modo compacto",
              url: "https://github.com/RogerOFG/Nubo/pull/139",
              repo: "RogerOFG/Nubo",
              number: 139,
              isDraft: false,
              ci: "success",
              review: "pending",
              headSha: "71bc20e",
            },
          ],
          mainCI: [
            {
              repo: "RogerOFG/Nubo",
              url: "https://github.com/RogerOFG/Nubo",
              branch: "main",
              ci: "success",
              headSha: "4f21a90",
            },
          ],
        },
        activity: {
          total: 312,
          fetchedAt: now,
          weeks: Array.from({ length: 14 }, (_, wi) =>
            Array.from({ length: 7 }, (__, di) => {
              const lvl = (wi * 3 + di * 2) % 5;
              return {
                date: `2026-11-${String(((wi + di) % 28) + 1).padStart(2, "0")}`,
                count: lvl * 2,
                level: lvl,
                weekday: di,
              };
            }),
          ),
        },
      },
    });
  },
};

function buildChatReply(query: string, context: { kind?: string; name?: string } | null): string {
  const q = query.trim();
  const lower = q.toLowerCase();
  if (context?.name) {
    return `He analizado el archivo **${context.name}** en local.\n\n- Sin telemetría ni subida externa automática.\n- Puedes usar los chips de **Textos rápidos** o pedir otro resumen sobre \`${context.name}\`.`;
  }
  if (lower.includes("claude") || lower.includes("permiso") || lower.includes("codex")) {
    return `Tienes una sesión activa de **Claude Code** en \`Nubo\` y otra de **Codex**.\n\nPuedes aprobar permisos directamente desde la isla o abrir el terminal en **Windows Terminal** con un clic.`;
  }
  if (lower.includes("spotify") || lower.includes("letra") || lower.includes("música")) {
    const tr = TRACKS[trackIdx];
    return `Ahora suena **${tr.title}** de *${tr.artist}*.\n\nLas letras sincronizadas de **LRCLIB** se muestran una línea por delante en la vista compacta y completas junto al reproductor.`;
  }
  if (lower.includes("hola") || lower.includes("buenas")) {
    return "¡Hola! Soy **Nubo**. Estoy ejecutando tu simulación interactiva en Windows 11. Pregúntame lo que quieras o prueba a cambiarme de borde o de sombrero.";
  }
  return `Respuesta simulada en Español para:\n> ${q}\n\nEn la app real de Windows, este chat usa tus **claves API locales (BYOK)** o un servidor local como **Ollama** / **LM Studio**.`;
}

const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
  "plugin:event|listen": (args) => {
    const id = nextListenerId++;
    const handlerId = `_${args.handler}`;
    const fn = (window as unknown as Record<string, (e: unknown) => void>)[handlerId] ?? (args.handler as (e: unknown) => void);
    const tObj = args.target as { kind?: string; label?: string } | undefined;
    const target = tObj?.label ?? null;
    listeners.set(id, { id, event: String(args.event), target, fn });
    return id;
  },
  "plugin:event|unlisten": (args) => {
    listeners.delete(Number(args.eventId));
    return null;
  },
  "plugin:event|emit": (args) => {
    emitEvent(String(args.event), args.payload, null);
    return null;
  },
  "plugin:event|emit_to": (args) => {
    const targetObj = args.target as { label?: string } | undefined;
    emitEvent(String(args.event), args.payload, targetObj?.label ?? null);
    return null;
  },
  boot: () => ({
    settings: { ...mockSettings },
    screen: { x: 0, y: 0, width: window.innerWidth || 1000, height: window.innerHeight || 620, scale: 1 },
    version: "0.5.14",
    hookPath: "C:\\Users\\Demo\\.nubo\\hooks\\nubo-hook.exe",
    packaged: true,
    cursorPoll: false,
  }),
  set_system_languages: () => null,
  fit_zoom: () => false,
  reposition: () => null,
  set_collapsed: () => null,
  set_island_rect: () => null,
  focus_window: () => null,
  set_paused: () => null,
  log_line: () => null,
  save_settings: (args) => {
    if (args.settings && typeof args.settings === "object") {
      Object.assign(mockSettings, args.settings);
    }
    return null;
  },
  set_pill_outfit: (args) => {
    mockSettings.pillOutfits = {
      ...mockSettings.pillOutfits,
      [String(args.pillId)]: String(args.outfit),
    };
    return true;
  },
  custom_sounds: () => [...SOUND_NAMES],
  custom_sound: () => SILENT_WAV.slice(0),
  reveal_sounds_folder: () => null,
  reload_sounds: () => null,
  agent_hooks_status: () => ({
    integration_claude: true,
    agent_codex: true,
    agent_cursor: true,
    agent_antigravity: true,
    agent_gemini: true,
    agent_copilot: true,
    agent_opencode: true,
  }),
  key_ready: () => true,
  secret_present: () => true,
  claude_ready: () => true,
  subscription_status: () => [
    {
      provider: "anthropic",
      tool: "claude",
      installed: true,
      on: true,
      signIn: "claude",
      installUrl: "https://claude.ai",
      subscriptionOnly: false,
    },
  ],
  subscription_set: (args) => [
    {
      provider: String(args.provider ?? "anthropic"),
      tool: "claude",
      installed: true,
      on: Boolean(args.on),
      signIn: "claude",
      installUrl: "https://claude.ai",
      subscriptionOnly: false,
    },
  ],
  chat_models: (args) => {
    const p = String(args.provider ?? "anthropic");
    if (p === "ollama") {
      return [
        { id: "qwen2.5-coder:14b", label: "Qwen 2.5 Coder 14B (Local)" },
        { id: "llama3.2:latest", label: "Llama 3.2 (Local)" },
      ];
    }
    if (p === "openai") {
      return [
        { id: "gpt-4.1", label: "GPT-4.1" },
        { id: "o4-mini", label: "o4-mini" },
      ];
    }
    if (p === "google") {
      return [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }];
    }
    return [
      { id: "claude-opus-5", label: "Claude Opus 5" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    ];
  },
  claude_api_models: () => [
    { id: "claude-opus-5", label: "Claude Opus 5" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  ],
  chat_send: async (args) => {
    await new Promise((r) => setTimeout(r, 340));
    const query = String(args.query ?? "");
    const context = (args.context as { kind?: string; name?: string } | null) ?? null;
    return { text: buildChatReply(query, context) };
  },
  chat_reset: () => null,
  codex_plan_usage: () => {
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      rateLimits: {
        planType: "pro",
        primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: nowSec + 7800 },
        secondary: { usedPercent: 49, windowDurationMins: 10080, resetsAt: nowSec + 345600 },
      },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [{ status: "available", expiresAt: nowSec + 864000 }],
      },
    };
  },
  spotify_installed: () => true,
  spotify_open: () => true,
  spotify_refresh: () => {
    const now = Date.now();
    spotifyState = { ...spotifyState, position: positionSpotify(now), positionAt: now };
    const track = TRACKS[trackIdx];
    queueMicrotask(() => {
      emitEvent("spotify-artwork", {
        artUrl: track.artUrl,
        dataUrl: track.artDataUrl,
      });
    });
    return spotifyState;
  },
  spotify_control: (args) => {
    const action = String(args.action);
    const val = typeof args.value === "number" ? args.value : null;
    const now = Date.now();
    const curPos = positionSpotify(now);
    switch (action) {
      case "playPause":
        spotifyState = { ...spotifyState, playing: !spotifyState.playing, position: curPos, positionAt: now };
        break;
      case "next":
        trackIdx = (trackIdx + 1) % TRACKS.length;
        spotifyState = makeSpotifyState(true, 0);
        break;
      case "previous":
        trackIdx = (trackIdx - 1 + TRACKS.length) % TRACKS.length;
        spotifyState = makeSpotifyState(true, 0);
        break;
      case "seek":
        spotifyState = { ...spotifyState, position: val ?? 0, positionAt: now };
        break;
      case "shuffle":
        spotifyState = { ...spotifyState, shuffle: val != null ? val > 0 : !spotifyState.shuffle, position: curPos, positionAt: now };
        break;
      case "repeat":
        spotifyState = { ...spotifyState, repeat: val != null ? val > 0 : !spotifyState.repeat, position: curPos, positionAt: now };
        break;
      case "volume":
        spotifyState = { ...spotifyState, volume: Math.max(0, Math.min(100, val ?? spotifyState.volume)), position: curPos, positionAt: now };
        break;
    }
    emitEvent("spotify", spotifyState);
    emitEvent("spotify-artwork", {
      artUrl: TRACKS[trackIdx].artUrl,
      dataUrl: TRACKS[trackIdx].artDataUrl,
    });
    return true;
  },
  spotify_level: () => {
    if (!spotifyState.playing) return 0;
    const t = performance.now() / 1000;
    const beat = 0.52 + 0.28 * Math.sin(t * 7.2) + 0.14 * Math.cos(t * 13.4);
    return Math.max(0.22, Math.min(0.95, beat));
  },
  spotify_lyrics: (args) => {
    const title = String(args.title ?? "");
    const match = TRACKS.find((tr) => tr.title === title) ?? TRACKS[trackIdx];
    return match.lrc;
  },
  todo_load: () => structuredClone(todoData),
  todo_save: (args) => {
    if (args.todo && typeof args.todo === "object") {
      todoData = structuredClone(args.todo as TodoData);
    }
    return structuredClone(todoData);
  },
  snippets_load: () => structuredClone(snippetsData),
  snippets_save: (args) => {
    if (Array.isArray(args.items)) {
      snippetsData = structuredClone(args.items as Snippet[]);
    }
    return structuredClone(snippetsData);
  },
  snippet_copy: (args) => {
    const text = String(args.text ?? "");
    try {
      void navigator.clipboard?.writeText(text).catch(() => {});
    } catch {
      /* ignore clipboard permission inside iframe */
    }
    return true;
  },
  ingest_file: (args) => {
    const path = String(args.path ?? "archivo.md");
    const name = path.split(/[\\/]/).pop() || "archivo.md";
    return { name, path, size: 4280 };
  },
  drag_shelf_file: () => true,
  drop_into_session: () => "pasted",
  approval_ack: () => null,
  approval_decision: (args) => {
    const decision = args.decision;
    const reqId = String(args.requestId ?? "");
    if (!reqId.startsWith("sim-perm-") || (decision !== "allow" && decision !== "deny")) return null;
    queueMicrotask(() => emitEvent("approval-expired", reqId));
    if (decision === "allow") {
      window.setTimeout(() => {
        emitEvent("hook", {
          hook_event_name: "PostToolUse",
          session_id: "sess-claude-demo",
          cwd: "C:\\dev\\Nubo",
          tool_name: "Bash",
          tool_input: { command: "npm test -- --run" },
        });
      }, 450);
      window.setTimeout(() => {
        emitEvent("hook", {
          hook_event_name: "Stop",
          session_id: "sess-claude-demo",
          cwd: "C:\\dev\\Nubo",
          last_assistant_message: simLanguage === "en"
            ? "Permission granted. All 48 demo tests passed."
            : "Permiso concedido. Pasaron las 48 pruebas de la demo.",
        });
      }, 1450);
    }
    return null;
  },
  approval_answer: (args) => {
    const reqId = String(args.requestId ?? "");
    if (reqId.startsWith("sim-")) {
      window.setTimeout(() => {
        emitEvent("hook", {
          hook_event_name: "Stop",
          session_id: "sess-claude-demo",
          cwd: "C:\\dev\\Nubo",
          last_assistant_message: "Preferencia aplicada: modo lateral con letras sincronizadas activado.",
        });
      }, 1100);
    }
    return null;
  },
  approval_decline: () => null,
  begin_island_move: (args) => {
    if (islandMoveDelegate) {
      return islandMoveDelegate.beginMove(Number(args.x ?? 0), Number(args.y ?? 0));
    }
    return false;
  },
  center_island: (args) => {
    islandMoveDelegate?.center(Boolean(args.animate ?? true));
    return null;
  },
  cancel_island_move: () => {
    islandMoveDelegate?.cancel();
    return null;
  },
  desktop_nubo_info: () => desktopDelegate?.getInfo() ?? { mode: "window", onDesktop: false },
  desktop_nubo_fly_out: (args) => desktopDelegate?.flyOut(Boolean(args.anywhere)) ?? false,
  desktop_nubo_fly_home: (args) => desktopDelegate?.flyHome(Boolean(args.forget)) ?? true,
  desktop_nubo_pick_up: (args) => desktopDelegate?.pickUp(Number(args.x ?? 0), Number(args.y ?? 0)) ?? false,
  desktop_nubo_carry: () => null,
  desktop_nubo_carry_end: () => null,
  desktop_nubo_drag_begin: () => desktopDelegate?.dragBegin() ?? null,
  desktop_nubo_drag_move: (args) => {
    desktopDelegate?.dragMove(Number(args.x ?? 0), Number(args.y ?? 0));
    return null;
  },
  desktop_nubo_drag_end: (args) => {
    desktopDelegate?.dragEnd(Number(args.x ?? 0), Number(args.y ?? 0));
    return null;
  },
  desktop_nubo_set_asleep: (args) => {
    desktopDelegate?.setAsleep(Boolean(args.asleep));
    return null;
  },
  github_refresh: () => {
    MockState.emitGitHubIntegration();
    return null;
  },
  refresh_integration: () => {
    MockState.emitGitHubIntegration();
    return null;
  },
  open_url: () => null,
  open_session: () => true,
  open_in_vscode: () => true,
  open_claude_desktop: () => true,
  open_codex_desktop: () => true,
  open_settings_window: () => null,
  launch_session: () => true,
  pick_folder: () => "C:\\dev\\Nubo",
  list_monitors: () => [{ key: "primary", label: "Pantalla principal (1920 × 1080)" }],
  update_status: () => ({
    phase: "idle",
    currentVersion: "0.5.14",
    latestVersion: null,
    consent: false,
    packaged: true,
    store: false,
  }),
  recap_history: () => ({
    turns: [],
    decisions: [],
    prefs: { enabled: true, hideProjects: false, lastShownWeek: null },
  }),
  recap_prefs: () => ({ enabled: true, hideProjects: false, lastShownWeek: null }),
  whatsapp_island: () => ({ enabled: false, ready: false, chats: [] }),
  phone_link_status: () => ({
    enabled: false,
    running: false,
    port: 0,
    host: "",
    name: "",
    clients: 0,
    error: null,
    relayState: "off",
  }),
};

(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: (callback: (e: unknown) => void) => {
    const id = nextCbId++;
    (window as unknown as Record<string, unknown>)[`_${id}`] = callback;
    return id;
  },
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    await Promise.resolve();
    const fn = handlers[cmd];
    if (fn) return fn(args);
    return null;
  },
  metadata: {
    currentWindow: { label: "island" },
    currentWebview: { label: "island", windowLabel: "island" },
  },
};
