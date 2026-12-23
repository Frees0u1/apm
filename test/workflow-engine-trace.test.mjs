// The engine run trace (scripts/trace): deterministic, and equal to its saved copy.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runScenarios, TRACE_PATHS } from "../scripts/trace/scenarios.mjs";
import { newId, setIdSource } from "../workflow/lib/engine/store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAVED = path.join(root, "test/fixtures/engine-trace.jsonl");
const tmpBase = os.tmpdir();

test("trace: two runs of the scenarios give the same bytes, and they equal the saved copy", async () => {
  fs.mkdirSync(tmpBase, { recursive: true });
  const first = await runScenarios(root, { tmpBase });
  const second = await runScenarios(root, { tmpBase });
  assert.equal(first, second, "the trace differs between two runs of the same code");
  const saved = fs.readFileSync(SAVED, "utf8");
  if (first !== saved) {
    const a = first.split("\n");
    const b = saved.split("\n");
    const at = a.findIndex((line, i) => line !== b[i]);
    assert.fail(`the engine trace differs from test/fixtures/engine-trace.jsonl at line ${at + 1} (scenario ${JSON.parse(a[at] || "{}").scenario ?? "?"}); run \`npm run trace -- --update\` and review the diff`);
  }
});

test("trace: a copy holding only TRACE_PATHS gives the same bytes as the root", async () => {
  fs.mkdirSync(tmpBase, { recursive: true });
  const copy = fs.mkdtempSync(path.join(tmpBase, "trace-paths-"));
  try {
    for (const p of TRACE_PATHS) fs.cpSync(path.join(root, p), path.join(copy, p), { recursive: true });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(copy, "node_modules"));
    const whole = await runScenarios(root, { tmpBase });
    const partial = await runScenarios(copy, { tmpBase });
    assert.equal(partial, whole, "TRACE_PATHS lacks a path the traced engine code reads");
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test("newId: random hex unless an id source is set, and the source is cleared again", () => {
  const a = newId();
  const b = newId();
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  assert.match(newId(2), /^[0-9a-f]{4}$/);
  setIdSource((bytes) => "x".repeat(bytes));
  try {
    assert.equal(newId(3), "xxx");
  } finally {
    setIdSource(null);
  }
  assert.notEqual(newId(), newId());
});
