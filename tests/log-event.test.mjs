// nubo.log lines from the interface: the shape log.rs `event` writes and the summary counts
// (`area.code ok|warn|error key=value …`), and no free text left in the island's code.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { eventLine } = await import("../src/core/log-event.ts");

test("an event reads as area, code, level and fields", () => {
  assert.equal(eventLine("island", "ok", "boot_ready"), "island.boot_ready ok");
  assert.equal(eventLine("island", "ok", "drag", { type: "drop", files: 2 }), "island.drag ok type=drop files=2");
  assert.equal(eventLine("island", "error", "ui_error", { at: 'TypeError | at f (a.js:1:2) "x"' }),
    'island.ui_error error at="TypeError | at f (a.js:1:2) \\"x\\""');
  assert.equal(eventLine("agents", "warn", "x", { failed: true, empty: "" }), 'agents.x warn failed=true empty=""');
});

test("a name the code got wrong is marked, never written as free text", () => {
  assert.equal(eventLine("Island", "ok", "boot ready", { "a b": 1 }), "invalid.invalid ok invalid=1");
});

test("values stay on one line and are cut", () => {
  const line = eventLine("ui", "warn", "x", { text: "a\nb" + "c".repeat(400) });
  assert.ok(!line.includes("\n"));
  assert.ok(line.length < 330, String(line.length));
});

test("the island writes to the log only through Bridge.event, with fixed names", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".ts")) files.push(path);
    }
  };
  walk(src);
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (/Bridge\.log\(/.test(text)) offenders.push(`${file}: Bridge.log`);
    for (const [, area, level, code] of text.matchAll(/Bridge\.event\(\s*"([^"]*)",\s*([^,]+),\s*"([^"]*)"/g)) {
      if (!/^[a-z][a-z0-9_]*$/.test(area) || !/^[a-z][a-z0-9_]*$/.test(code)) offenders.push(`${file}: ${area}.${code}`);
      if (level.startsWith('"') && !['"ok"', '"warn"', '"error"'].includes(level)) offenders.push(`${file}: ${level}`);
    }
  }
  assert.deepEqual(offenders, []);
});
