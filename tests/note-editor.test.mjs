import test from "node:test";
import assert from "node:assert/strict";
import {
  matchBlockTrigger,
  matchInlineAtCaret,
  parseInlineTokens,
  parseMarkdownLines,
  stripMarkdownPreview,
} from "../src/views/note-editor.ts";

test("parseMarkdownLines handles headings, lists, checklists, quotes and rules", () => {
  const md = [
    "# AMERICANA - n8n",
    "## Flujo",
    "### Detalle",
    "- Primer paso",
    "1. Ordenado",
    "- [ ] Pendiente",
    "- [x] Hecho",
    "> Cita importante",
    "---",
    "Texto normal",
  ].join("\n");
  const lines = parseMarkdownLines(md);
  assert.deepEqual(
    lines.map((l) => [l.kind, l.text, l.checked ?? null, l.num ?? null]),
    [
      ["h1", "AMERICANA - n8n", null, null],
      ["h2", "Flujo", null, null],
      ["h3", "Detalle", null, null],
      ["bullet", "Primer paso", null, null],
      ["ordered", "Ordenado", null, "1."],
      ["check", "Pendiente", false, null],
      ["check", "Hecho", true, null],
      ["quote", "Cita importante", null, null],
      ["hr", "", null, null],
      ["p", "Texto normal", null, null],
    ],
  );
});

test("parseInlineTokens parses bold, italic, strike and code without breaking snake_case", () => {
  assert.deepEqual(
    parseInlineTokens("Hola **negrita** y *cursiva* con `npm test`, ~~viejo~~ y foo_bar_baz"),
    [
      { kind: "text", text: "Hola " },
      { kind: "strong", text: "negrita" },
      { kind: "text", text: " y " },
      { kind: "em", text: "cursiva" },
      { kind: "text", text: " con " },
      { kind: "code", text: "npm test" },
      { kind: "text", text: ", " },
      { kind: "del", text: "viejo" },
      { kind: "text", text: " y foo_bar_baz" },
    ],
  );
});

test("matchInlineAtCaret converts completed delimiters while typing", () => {
  assert.deepEqual(matchInlineAtCaret("Hola **mundo**"), { start: 5, end: 14, kind: "strong", inner: "mundo" });
  assert.deepEqual(matchInlineAtCaret("Hola *mundo*"), { start: 5, end: 12, kind: "em", inner: "mundo" });
  assert.deepEqual(matchInlineAtCaret("Usa `git status`"), { start: 4, end: 16, kind: "code", inner: "git status" });
  assert.deepEqual(matchInlineAtCaret("Texto ~~malo~~"), { start: 6, end: 14, kind: "del", inner: "malo" });
  // Incomplete bold should not trigger italic prematurely.
  assert.equal(matchInlineAtCaret("Hola **mundo*"), null);
  assert.equal(matchInlineAtCaret("foo_bar_"), null);
});

test("matchBlockTrigger recognizes block prefixes after space", () => {
  assert.deepEqual(matchBlockTrigger("# "), { kind: "h1", rest: "" });
  assert.deepEqual(matchBlockTrigger("## Sección"), { kind: "h2", rest: "Sección" });
  assert.deepEqual(matchBlockTrigger("- item"), { kind: "bullet", rest: "item" });
  assert.deepEqual(matchBlockTrigger("[ ] revisar"), { kind: "check", checked: false, rest: "revisar" });
  assert.deepEqual(matchBlockTrigger("> nota"), { kind: "quote", rest: "nota" });
  assert.equal(matchBlockTrigger("#sin-espacio"), null);
});

test("stripMarkdownPreview removes raw markdown markers for clean single-line list previews", () => {
  assert.equal(stripMarkdownPreview("# **AMERICANA** - `n8n`\nsegunda línea"), "AMERICANA - n8n");
  assert.equal(stripMarkdownPreview("---\n- [ ] Revisar *flujo*"), "☐ Revisar flujo");
});
