#!/usr/bin/env node
// Measure actual emitted JS, including transitive static imports, for each
// first visit. Run after `npm run build -- --manifest`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const out = process.argv[2] ?? "dist";
const manifest = JSON.parse(readFileSync(join(out, ".vite/manifest.json"), "utf8"));

function dependencies(entry, visited = new Set()) {
  if (visited.has(entry)) return visited;
  if (!manifest[entry]) throw new Error(`Missing bundle manifest entry ${entry}`);
  visited.add(entry);
  for (const child of manifest[entry].imports ?? []) dependencies(child, visited);
  return visited;
}

const files = new Map();
function measure(entries) {
  let raw = 0;
  let gzip = 0;
  for (const file of new Set([...entries].map((key) => manifest[key].file))) {
    if (!file.endsWith(".js")) continue;
    if (!files.has(file)) {
      const data = readFileSync(join(out, file));
      files.set(file, [data.length, gzipSync(data).length]);
    }
    const [bytes, compressed] = files.get(file);
    raw += bytes;
    gzip += compressed;
  }
  return `${(raw / 1000).toFixed(2)} | ${(gzip / 1000).toFixed(2)}`;
}

const initial = dependencies("index.html");
console.log("## Desktop JavaScript size\n");
console.log("| Load | kB | gzip kB |");
console.log("| --- | ---: | ---: |");
console.log(`| Home and English fallback | ${measure(initial)} |`);
for (const key of [
  ...["zh-CN", "zh-TW", "ja-JP"].map((code) => `src/i18n/${code}.ts`),
  ...["Rules", "Proxy", "Activity", "Settings"].map((page) => `src/pages/${page}Page.tsx`),
]) {
  if (!manifest[key]?.isDynamicEntry || initial.has(key)) {
    throw new Error(`${key} must remain a lazy import`);
  }
  const extra = [...dependencies(key)].filter((item) => !initial.has(item));
  console.log(`| + ${manifest[key].name} | ${measure(extra)} |`);
}
console.log(`| All emitted JS, including demo | ${measure(Object.keys(manifest))} |`);
