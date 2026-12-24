import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { missingHarnessMessage, parseAgentStates, resolveAgentStates } from "../scripts/screenshots/ref-agents.mjs";

const fixtures = 'export const AGENT_STATES = ["live", "engine", "replay"] as const;\nexport type AgentsState = (typeof AGENT_STATES)[number];\n';

test("parseAgentStates reads the list of a ref's fixtures", () => {
  assert.deepEqual(parseAgentStates(fixtures, "origin/main"), ["live", "engine", "replay"]);
});

test("parseAgentStates reads the list of this checkout", () => {
  const states = parseAgentStates(fs.readFileSync(new URL("../scripts/screenshots/agents-fixtures.ts", import.meta.url), "utf8"), "HEAD");
  assert.ok(states.includes("live") && states.includes("history"));
  assert.ok(!states.includes("replay"), "the board has no replay state (#1707)");
});

test("parseAgentStates names the ref when the list is missing", () => {
  assert.throws(() => parseAgentStates("export const OTHER = [];", "v1"), /Cannot read AGENT_STATES.*of v1/);
  assert.throws(() => parseAgentStates("", "v1"), /of v1/);
});

test("an explicit state that the ref does not know is an error naming both lists", () => {
  assert.throws(
    () => resolveAgentStates({ requested: ["live", "lite", "busy"], defaults: [], refStates: ["live", "engine"], ref: "old" }),
    (e) => /old does not know the Agents state lite, busy\. It knows: live, engine\./.test(e.message),
  );
});

test("explicit known states pass through", () => {
  assert.deepEqual(resolveAgentStates({ requested: ["engine"], defaults: ["live"], refStates: ["live", "engine"], ref: "r" }), { states: ["engine"], skipped: [] });
});

test("the default list keeps the known states and reports the others", () => {
  assert.deepEqual(
    resolveAgentStates({ requested: null, defaults: ["live", "lite", "engine"], refStates: ["live", "engine"], ref: "r" }),
    { states: ["live", "engine"], skipped: ["lite"] },
  );
});

test("the missing harness message names the ref", () => {
  assert.match(missingHarnessMessage("old-ref"), /^old-ref has no scripts\/screenshots\/agents-harness\.tsx/);
});
