// The website names no version of its own: it went stale with every release.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const site = join(root, "docs");
const pages = readdirSync(site, { recursive: true })
  .filter((name) => name.endsWith(".html") && !name.startsWith("oficina"))
  .map((name) => join(site, name));

test("no page of the website carries a version of Nubo that will go stale", () => {
  assert.ok(pages.length > 3);
  for (const page of pages) {
    const text = readFileSync(page, "utf8");
    const name = relative(root, page);
    assert.doesNotMatch(text, /Nubo-Windows-\d/, `${name}: an installer's file name`);
    assert.doesNotMatch(text, /brand-version|softwareVersion/, name);
    assert.doesNotMatch(text, /\bv0\.\d+\.\d+\b/, name);
  }
});

test("the documented checksum command finds the installers as they are named", () => {
  const pack = readFileSync(join(root, "scripts/pack.mjs"), "utf8");
  const names = [...pack.matchAll(/Nubo-Windows[^"'`\s]*-setup\.exe/g)].map((m) => m[0].replace(/\$\{[^}]+\}/, "9.9.9"));
  assert.ok(names.length > 0);
  for (const page of ["docs/support.html", "docs/en/support.html"]) {
    const pattern = readFileSync(join(root, page), "utf8").match(/Get-FileHash \.\\(\S+)/)[1];
    const glob = new RegExp(`^${pattern.replaceAll(".", "\\.").replaceAll("*", ".*")}$`);
    for (const name of names) assert.match(name, glob, page);
  }
});
