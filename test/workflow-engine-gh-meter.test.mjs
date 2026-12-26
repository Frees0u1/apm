// The gh meter: a tick counts the gh calls of the engine, by step and by kind, and engine.json records them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { makeGh, setGhStep, withGhMeter } from "../workflow/lib/github.mjs";
import { attachStore, setup } from "./engine-tick-helper.mjs";

const TOKEN = "ghp_" + "a".repeat(30);

function fakeRunner({ fail = () => false } = {}) {
  const seen = [];
  const runner = (cmd, args, opts) => {
    seen.push({ cmd, args, opts });
    if (fail(args)) throw Object.assign(new Error("boom"), { status: 1, stderr: "boom" });
    return "{}\n";
  };
  return { runner, seen };
}

// The kind a call is recorded under: the first two words that are not flags; api is graphql or rest.
function keyOf(...args) {
  const { gh } = makeGh("/repo", { runner: fakeRunner().runner });
  const kinds = withGhMeter((m) => { gh(...args); return m.record().kinds; });
  return Object.keys(kinds).join();
}

test("the kind of a call: two words, api graphql or api rest (AC-2)", () => {
  assert.equal(keyOf("pr", "view", "12", "--json", "title"), "pr view");
  assert.equal(keyOf("issue", "view", "-R", "x", "5"), "issue view");
  assert.equal(keyOf("--version"), "gh");
  assert.equal(keyOf("api", "graphql", "-f", "query=x"), "api graphql");
  assert.equal(keyOf("api", "repos/{owner}/{repo}/issues/7/comments", "--paginate"), "api rest");
  assert.equal(keyOf("api", "-X", "POST", "repos/{owner}/{repo}/issues/7/labels", "-f", "labels[]=Working"), "api rest");
  assert.equal(keyOf("api", "-X", "POST", "graphql"), "api graphql");
});

test("makeGh: counts calls inside a meter, failed ones too, and records nothing outside (AC-1, AC-2)", () => {
  const { runner } = fakeRunner({ fail: (args) => args[0] === "bad" });
  const { gh } = makeGh("/repo", { runner });
  gh("pr", "list");
  assert.equal(withGhMeter((m) => m.record()).calls, 0, "a call before the meter is not counted");
  const record = withGhMeter((m) => {
    setGhStep("route");
    gh("pr", "view", "1", "--token", TOKEN);
    gh("pr", "view", "2");
    assert.throws(() => gh("bad", "call", TOKEN));
    setGhStep("fill");
    gh("api", "repos/{owner}/{repo}/issues/3");
    return m.record();
  });
  gh("pr", "list");
  assert.equal(record.calls, 4);
  assert.deepEqual(Object.keys(record.steps).sort(), ["fill", "route"]);
  assert.equal(record.steps.route.calls, 3);
  assert.equal(record.steps.fill.calls, 1);
  assert.deepEqual(Object.keys(record.kinds).sort(), ["api rest", "bad call", "pr view"]);
  assert.equal(record.kinds["pr view"].calls, 2);
  assert.ok(!JSON.stringify(record).includes(TOKEN), "no argument beyond the kind is recorded");
});

test("makeGh: the runner gets the same argv and options as without a meter (AC-5)", () => {
  const { runner, seen } = fakeRunner();
  const { gh } = makeGh("/repo", { runner });
  gh("pr", "view", "9");
  withGhMeter(() => gh("pr", "view", "9"));
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], seen[1]);
  assert.equal(seen[0].cmd, "gh");
  assert.deepEqual(seen[0].args, ["pr", "view", "9"]);
  assert.equal(seen[0].opts.cwd, "/repo");
});

test("tick: engine.json holds the gh totals, by step and by kind; status prints one line (AC-3, AC-4, AC-6)", async (t) => {
  const { dir, engine, snapshot } = setup(t);
  const { runner } = fakeRunner();
  const { gh } = makeGh(dir, { runner });
  engine.github = {
    refresh: () => {
      gh("api", "graphql", "-f", "query=x");
      gh("api", "repos/{owner}/{repo}/issues/1");
      return snapshot;
    },
  };
  const result = await tick(engine);
  const record = result.health.gh;
  assert.equal(record.steps.snapshot.calls, 2);
  assert.equal(record.calls, 2);
  assert.equal(typeof record.ms, "number");
  assert.equal(record.kinds["api graphql"].calls, 1);
  assert.equal(record.kinds["api rest"].calls, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "engine.json"), "utf8")).gh, record);
  const now = Date.parse(result.health.lastTick) + 1000;
  assert.match(formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" }), /^gh calls\s+2 calls · \d+ ms \(last tick\)$/m);
  const health = JSON.parse(fs.readFileSync(path.join(dir, "engine.json"), "utf8"));
  delete health.gh;
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify(health));
  assert.doesNotMatch(formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" }), /gh calls/);
});

test("hard-off tick: engine.json holds a gh record too (AC-3)", async (t) => {
  const { dir, engine } = setup(t);
  attachStore(t, engine).addRuntime({ kind: "pause", hard: true, drain: false, by: "alice", reason: "stop" });
  const result = await tick(engine);
  assert.equal(result.hardOff, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "engine.json"), "utf8")).gh, { calls: 0, ms: 0, steps: {}, kinds: {} });
});
