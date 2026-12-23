// The kept store stays bounded and every caller uses a static name (client/kept.ts): pure, no network.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { keptRead, keptWrite } from "../client/kept.ts";

const held = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => i).filter((i) => keptRead(`${prefix}${i}`, -1) !== -1).length;

test("the store drops the least recently written names above its cap", () => {
  for (let i = 0; i < 500; i++) keptWrite(`cap:${i}`, -1, i);
  const n = held("cap:", 500);
  assert.ok(n >= 16 && n < 500, `${n} names held`); // well above the real key set, far below the writes
  assert.equal(keptRead("cap:0", -2), -2);
  assert.equal(keptRead("cap:499", -2), 499);
});

test("a rewritten name counts as recent", () => {
  keptWrite("recent:a", 0, 1);
  for (let i = 0; i < 40; i++) keptWrite(`recent:fill:${i}`, 0, i);
  keptWrite("recent:a", 0, 2);
  for (let i = 0; i < 40; i++) keptWrite(`recent:more:${i}`, 0, i);
  assert.equal(keptRead("recent:a", -1), 2);
});

test("every client call site names a static key from a small fixed set", () => {
  const dir = new URL("../client/", import.meta.url);
  const names = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!/\.tsx?$/.test(f) || f === "kept.ts") continue;
    const src = readFileSync(new URL(f, dir), "utf8");
    for (const m of src.matchAll(/\b(?:useKept|keptRead|keptWrite)\s*(?:<[^(]*>)?\(\s*([^,)]+)/g)) {
      const arg = m[1].trim();
      assert.ok(/^"[^"$`]*"$/.test(arg) || /^[A-Z][A-Z0-9_]*$/.test(arg), `${f}: dynamic kept key ${arg}`);
      names.add(arg);
    }
  }
  assert.ok(names.size > 0 && names.size <= 16, `${names.size} kept keys`);
});
