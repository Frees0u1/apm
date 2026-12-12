import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BOARD_TRANSITIONS, canMove, DEFAULT_STATES } from "../shared/contracts.ts";
import { boardExceptions, chart, codeTransitions, compare, ENGINE_MOVES, parseSpecDiagram, scanCallSites } from "../workflow/lib/lifecycle.mjs";

const root = join(import.meta.dirname, "..");
const md = readFileSync(join(root, "workflow", "spec", "states.md"), "utf8");
const spec = parseSpecDiagram(md);
const exceptions = boardExceptions(md);
const code = codeTransitions(BOARD_TRANSITIONS);

test("the three board steps are read from the spec text", () => {
  const keys = new Set(exceptions.map(([f, t]) => `${f} ${t}`));
  assert.ok(keys.has("PendingReview Triage"));
  assert.ok(keys.has("Blocked PendingPick"));
  assert.ok(keys.has("Working Blocked"));
});

test("every move the code makes is in the spec diagram or a board step", () => {
  const { missingInSpec } = compare(spec, code, exceptions);
  assert.deepEqual(missingInSpec.map((e: { from: string; to: string; by: string[] }) => `${e.from} -> ${e.to} (${e.by.join(", ")})`), []);
});

test("every edge in the spec diagram is a move the code makes", () => {
  const { missingInCode } = compare(spec, code, exceptions);
  assert.deepEqual(missingInCode.map((e: { from: string; to: string }) => `${e.from} -> ${e.to}`), []);
});

test("a planted code move the spec lacks fails", () => {
  const board = { ...BOARD_TRANSITIONS, Backlog: ["PendingPick", "Working"] };
  const { missingInSpec } = compare(spec, codeTransitions(board), exceptions);
  assert.deepEqual(missingInSpec.map((e: { from: string; to: string }) => `${e.from} -> ${e.to}`), ["Backlog -> Working"]);
  const engine = { ...ENGINE_MOVES, planted: { from: ["Triage"], to: ["Working"], note: "planted" } };
  const planted = compare(spec, codeTransitions(BOARD_TRANSITIONS, engine), exceptions).missingInSpec;
  assert.deepEqual(planted.map((e: { from: string; to: string; by: string[] }) => `${e.from} -> ${e.to} (${e.by.join(", ")})`), ["Triage -> Working (planted)"]);
});

test("a planted spec edge the code lacks fails", () => {
  const { missingInCode } = compare([...spec, ["Backlog", "Working"]], code, exceptions);
  assert.deepEqual(missingInCode.map((e: { from: string; to: string }) => `${e.from} -> ${e.to}`), ["Backlog -> Working"]);
});

test("a spec without a diagram is refused, and a changed board paragraph too", () => {
  assert.throws(() => parseSpecDiagram("no diagram"), /no stateDiagram-v2/);
  assert.throws(() => boardExceptions(md.replace("plus three steps:", "plus steps:")), /three steps/);
});

test("every setState on STATES carries a tag naming a declared move, and every move is tagged", () => {
  const { tags, untagged } = scanCallSites(root);
  assert.deepEqual(untagged, []);
  assert.deepEqual(tags.filter((t: { id: string }) => !(t.id in ENGINE_MOVES)).map((t: { id: string }) => t.id), []);
  const tagged = new Set(tags.map((t: { id: string }) => t.id));
  assert.deepEqual(Object.keys(ENGINE_MOVES).filter((id) => !tagged.has(id)), []);
});

test("the call-site scan sees a call with STATES after a nested paren or on the next line", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-"));
  mkdirSync(join(dir, "workflow", "lib"), { recursive: true });
  writeFileSync(join(dir, "workflow", "lib", "x.mjs"), "gh.setState(Number(sub), STATES, to);\ngh.setState(n,\n  STATES, to);\ngh.setState(n, sizes, label);\n");
  assert.deepEqual(scanCallSites(dir).untagged.map((u: { line: number }) => u.line), [1, 2]);
});

test("the board's canMove agrees with its exported table", () => {
  for (const [from, tos] of Object.entries(BOARD_TRANSITIONS)) for (const to of tos) assert.ok(canMove(from || null, to, DEFAULT_STATES), `${from} -> ${to}`);
});

test("the chart marks each edge", () => {
  const out = chart(spec, code, exceptions);
  assert.match(out, /^stateDiagram-v2\n/);
  assert.match(out, /Backlog --> PendingPick: both/);
  assert.match(out, /PendingDesign --> Blocked: code \(board step\)/);
  assert.match(chart([...spec, ["Backlog", "Working"]], code, exceptions), /Backlog --> Working: spec only/);
});
