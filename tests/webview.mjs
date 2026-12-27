// The rest of a webview for the tests that load a whole window (the Nubo
// window's settings, the island): the stylesheets left out, the sources Node
// cannot strip transpiled, and the parts of the DOM fakedom.mjs has no use for.
// Import it before the sources, and call installWebview() first.

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { installFakeDom } from "./fakedom.mjs";
import { internals } from "./tauri.mjs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    // Parameter properties are beyond Node's type stripping: transpiled as Vite does.
    if (url.startsWith("file:") && url.includes("/src/") && url.endsWith(".ts")) {
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      return { format: "module", source: outputText.replaceAll("import.meta.env", "({})"), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

/** A canvas context that takes every call and draws nothing. */
const painter = new Proxy({}, {
  get: (target, key) => key in target ? target[key]
    : key === "measureText" ? () => ({ width: 0 })
      : (..._args) => ({ addColorStop() {}, data: [] }),
  set: (target, key, value) => { target[key] = value; return true; },
});

/** Listeners on the window and the document, to count them and to fire them. */
function listening(target) {
  const listeners = new Map();
  target.addEventListener = (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]);
  target.removeEventListener = (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter((x) => x !== fn));
  return {
    count: (type) => type ? (listeners.get(type) ?? []).length : [...listeners.values()].reduce((n, l) => n + l.length, 0),
    fire: (type, event = {}) => {
      for (const fn of listeners.get(type) ?? []) fn({ type, preventDefault() {}, stopPropagation() {}, ...event });
    },
  };
}

/** Tauri events still listened to, by name: the real unlisten() goes through here. */
const events = new Map();
export const listenersOf = (event) => [...events.values()].filter((e) => e.event === event).length;
export const allListeners = () => events.size;
export function emitAll(event, payload) {
  for (const e of [...events.values()]) if (e.event === event) e.handler({ event, id: 0, payload });
}
/** What Rust answers, by command; a function is called with the arguments. */
export const answers = new Map();
export const sentCalls = [];

export function installWebview() {
  const dom = installFakeDom();
  const make = document.createElement;
  const Element = Object.getPrototypeOf(make("div"));
  // Reflected attributes and the tree methods the windows use.
  const reflect = (name, type) => Object.defineProperty(Element, name, {
    configurable: true,
    get() { return type === Boolean ? this.attributes.has(name) : (this.attributes.get(name) ?? ""); },
    set(v) {
      if (type === Boolean && !v) this.attributes.delete(name);
      else this.attributes.set(name, type === Boolean ? "" : String(v));
    },
  });
  for (const name of ["id", "type", "min", "max"]) reflect(name, String);
  for (const name of ["disabled", "hidden", "checked"]) reflect(name, Boolean);
  const values = new WeakMap();
  Object.defineProperties(Element, {
    value: {
      configurable: true,
      get() { return values.get(this) ?? this.attributes.get("value") ?? (this.tagName === "SELECT" ? this.options[0]?.value : "") ?? ""; },
      set(v) { values.set(this, String(v)); },
    },
    valueAsNumber: { configurable: true, get() { return Number(this.value); } },
    options: { configurable: true, get() { return this.children.filter((c) => c.tagName === "OPTION"); } },
    isConnected: {
      configurable: true,
      get() {
        for (let n = this; n; n = n.parentNode) if (n === document.body) return true;
        return false;
      },
    },
    lastChild: { configurable: true, get() { return this.childNodes.at(-1) ?? null; } },
    firstElementChild: { configurable: true, get() { return this.children[0] ?? null; } },
  });
  const matches = (el, selector) => selector.split(",").some((one) => {
    const s = one.trim();
    const attribute = s.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (attribute) {
      const data = attribute[1].replace(/^data-/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
      const value = el.getAttribute(attribute[1]) ?? el.dataset[data];
      return value !== undefined && value !== null && (attribute[2] === undefined || value === attribute[2]);
    }
    const [tag, ...classes] = s.split(".");
    return (!tag || el.tagName === tag.toUpperCase()) && classes.every((c) => el.classList.contains(c));
  });
  const { append, prepend, replaceChildren } = Element;
  // As in a real DOM, a node leaves its old parent for the new one.
  const moving = (method) => function (...nodes) {
    for (const n of nodes) if (typeof n !== "string") n.parentNode?.removeChild(n);
    method.call(this, ...nodes);
  };
  Object.assign(Element, {
    append: moving(append),
    prepend: moving(prepend),
    replaceChildren: moving(replaceChildren),
    appendChild(node) { this.append(node); return node; },
    insertBefore(node, ref) {
      node.parentNode?.removeChild(node);
      const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
      this.childNodes = [...this.childNodes.slice(0, at), node, ...this.childNodes.slice(at)];
      node.parentNode = this;
      return node;
    },
    before(...nodes) { for (const n of nodes) this.parentNode.insertBefore(n, this); },
    after(...nodes) {
      const siblings = this.parentNode.childNodes;
      const next = siblings[siblings.indexOf(this) + 1] ?? null;
      for (const n of nodes) this.parentNode.insertBefore(n, next);
    },
    replaceWith(...nodes) { this.before(...nodes); this.remove(); },
    contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; },
    matches(selector) { return matches(this, selector); },
    closest(selector) { for (let n = this; n?.nodeType === 1; n = n.parentNode) if (matches(n, selector)) return n; return null; },
    querySelectorAll(selector) { return [...this.walk()].filter((e) => matches(e, selector)); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x !== fn)); },
    toggleAttribute(name, on = !this.attributes.has(name)) { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); },
    hasAttribute(name) { return this.attributes.has(name); },
    getContext: () => painter,
    animate: () => ({ cancel() {}, finished: Promise.resolve() }),
    getAnimations: () => [],
    focus() { document.activeElement = this; },
    blur() { if (document.activeElement === this) document.activeElement = document.body; },
    releasePointerCapture() {},
    hasPointerCapture: () => false,
    scrollTo() {},
  });
  for (const size of ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight", "offsetTop", "offsetLeft"]) Element[size] = 0;
  const style = (el) => Object.assign(el.style, {
    getPropertyValue: (k) => el.style[k] ?? "",
    removeProperty: (k) => { delete el.style[k]; },
  });
  document.createElement = (tag) => { const el = make(tag); style(el); return el; };
  const makeNs = document.createElementNS;
  document.createElementNS = (ns, tag) => { const el = makeNs(ns, tag); style(el); return el; };

  document.documentElement = document.createElement("html");
  document.activeElement = document.body;
  // Asleep, so no animation loop runs.
  document.visibilityState = "hidden";
  document.hidden = true;
  document.hasFocus = () => false;
  document.getElementById = (id) => [...document.body.walk()].find((e) => e.id === id) ?? null;
  document.querySelector = (s) => document.body.querySelector(s);
  document.querySelectorAll = (s) => document.body.querySelectorAll(s);
  const doc = listening(document);
  const win = listening(window);
  // Frames are kept, never run: a test that wants one calls it.
  let frames = 0;
  globalThis.requestAnimationFrame = () => ++frames;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.innerWidth = 800;
  globalThis.innerHeight = 600;
  globalThis.devicePixelRatio = 1;
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  for (const name of ["ResizeObserver", "MutationObserver", "IntersectionObserver"]) {
    globalThis[name] = class { observe() {} unobserve() {} disconnect() {} };
  }
  globalThis.Path2D = class { constructor() { return new Proxy(this, { get: () => () => {} }); } };
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k),
  };

  internals.metadata = { currentWindow: { label: "island" }, currentWebview: { label: "island", windowLabel: "island" } };
  let next = 0;
  internals.invoke = async (cmd, args) => {
    if (cmd === "plugin:event|listen") {
      events.set(++next, { event: args.event, handler: args.handler });
      return next;
    }
    if (cmd === "plugin:event|unlisten") return void events.delete(args.eventId);
    sentCalls.push([cmd, args]);
    const answer = answers.get(cmd);
    return typeof answer === "function" ? answer(args) : answer ?? null;
  };
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  return { dom, doc, win };
}

export const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
};
