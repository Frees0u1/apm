import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { handleRequest, serve } from "../workflow/lib/engine/serve.mjs";
import { INSTALL_IN_PROGRESS_EXIT } from "../workflow/lib/kit-intact.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { stateDirFrom } from "./state-dir-helper.mjs";

// A scratch repository with its own state directory (no network: gh is a stub that answers `[]`).
function scratch(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-serve-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-serve-state-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-serve-bin-"));
  t.after(() => [repo, state, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  useLocalProfile(repo, { env });
  for (const k of ["PASEO_AGENT_ID", "APM_ROLE", "ANTIGRAVITY_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "APM_IDENTITY"]) delete env[k];
  const cli = (args, input) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env, input });
  const one = (...args) => {
    const r = cli(args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const dir = stateDirFrom(cli(["state"]));
  return { repo, dir, cli, one };
}

const lines = (text) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("serve: each op answers the same JSON as its one-shot command (AC-1, AC-4, AC-5)", (t) => {
  const { dir, cli, one } = scratch(t);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "verifier", pr: 9, run: "v5", provider: "codex" }));
  runs.transition(dir, "v5", "cancelled");
  runs.createRun(dir, runs.newRun({ issue: 6, role: "verifier", pr: 10, run: "v6", provider: "codex" }));
  runs.transition(dir, "v6", "starting");
  runs.transition(dir, "v6", "running", { backend: { kind: "paseo", agentId: "abcdef123456" } });
  const requests = [
    { id: 1, op: "hello" },
    { id: 2, op: "panel-live" },
    { id: 3, op: "merge-queue" },
    { id: 4, op: "runs", args: { limit: 1 } },
    { id: 5, op: "runs", args: { before: "v5", limit: 5 } },
    { id: 6, op: "runs", args: { attention: true } },
    { id: 7, op: "config-view" },
    ...["status", "inbox", "runs", "runtime", "sidebar"].map((part, i) => ({ id: 8 + i, op: `panel-${part}` })),
    { id: 13, op: "permission-view" },
    { id: 14, op: "config-page" },
    { id: 15, op: "supervisor-summary", args: { since: "2026-12-01T00:00:00.000Z" } },
    { id: 16, op: "supervisor-summary" },
    { id: 17, op: "runs", args: { since: "24h", recentDays: true, limit: 5 } },
  ];
  const r = cli(["engine", "serve", "--stdio"], requests.map((q) => JSON.stringify(q)).join("\n") + "\n");
  assert.equal(r.status, 0, r.stderr);
  const replies = lines(r.stdout);
  assert.deepEqual(replies.map((x) => [x.id, x.ok]), requests.map((q) => [q.id, true]));
  const by = Object.fromEntries(replies.map((x) => [x.id, x.json]));
  assert.equal(by[1].protocol, 5);
  assert.equal(by[1].version, cli(["version"]).stdout.trim());
  const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === "at" ? undefined : x)));
  assert.deepEqual(strip(by[2]), strip(one("engine", "panel", "--live", "--json")));
  // Each part op answers what `engine panel --live --part <name> --json` prints.
  ["status", "inbox", "runs", "runtime", "sidebar"].forEach((part, i) => assert.deepEqual(strip(by[8 + i]), strip(one("engine", "panel", "--live", "--part", part, "--json")), part));
  assert.equal(cli(["engine", "panel", "--part", "status"]).status, 2, "--part needs --live");
  assert.equal(cli(["engine", "panel", "--live", "--part", "nope"]).status, 2, "an unknown part");
  assert.deepEqual(by[3], one("engine", "merge-queue", "--json"));
  assert.deepEqual(by[4], one("engine", "runs", "--rows", "--limit", "1", "--json"));
  assert.deepEqual(by[5], one("engine", "runs", "--rows", "--before", "v5", "--limit", "5", "--json"));
  assert.deepEqual(by[6], one("engine", "runs", "--rows", "--attention", "--json"));
  // The `config-page` op carries no permission lists (AC-1). `config-view` and `config --view --json` keep both (AC-3):
  // an older board reads `config-view` and still shows its permission panel.
  const view = one("config", "--view", "--json");
  const { permissionRules, permissionEntries, ...old } = view;
  assert.deepEqual(old, { sources: one("config", "--sources", "--json"), profiles: one("profile", "ls", "--json"), grants: one("permissions", "ls", "--json") });
  assert.deepEqual(by[7], view);
  assert.deepEqual(by[14], old);
  assert.equal(Object.hasOwn(by[14], "permissionRules"), false);
  assert.equal(Object.hasOwn(by[14], "permissionEntries"), false);
  // The `permission-view` op (AC-2): the effective list of every role, and the entries `permissions entry list` prints.
  assert.deepEqual(by[13], { permissionRules, permissionEntries });
  assert.deepEqual(permissionRules, one("permissions", "rules", "--json"));
  assert.deepEqual(permissionEntries, one("permissions", "entry", "list", "--json"));
  // The `supervisor-summary` op returns the same JSON as `supervisor summary --json --since <iso>`.
  assert.deepEqual(by[15], one("supervisor", "summary", "--json", "--since", "2026-12-01T00:00:00.000Z"));
  assert.deepEqual(Object.keys(by[16]).sort(), ["code", "defects", "permissions", "since", "swaps"]);
  assert.deepEqual(by[17], one("engine", "runs", "--rows", "--since", "24h", "--recent-days", "--limit", "5", "--json"));
});

test("serve: config-page loads no config and computes no rules; config-view still passes the config; permission-view gives {} when the config does not load (AC-1, AC-2)", () => {
  const seen = [];
  const deps = {
    configStore: () => "store",
    primaryRoot: () => "/primary",
    loadConfig: () => { seen.push("loadConfig"); throw new Error("bad config"); },
    configView: (store, opts) => { seen.push(["configView", store, opts]); return { json: { sources: {}, profiles: {}, grants: [] } }; },
    permissionPanel: () => { seen.push("permissionPanel"); return { permissionRules: [] }; },
  };
  const ask = (op) => handleRequest(JSON.stringify({ id: 1, op }), { root: "/unused", deps });
  assert.deepEqual(ask("config-page"), { id: 1, ok: true, json: { sources: {}, profiles: {}, grants: [] } });
  assert.deepEqual(seen, [["configView", "store", { primary: "/primary" }]], "no loadConfig, no permissionPanel");
  seen.length = 0;
  // `config-view` loads the config and hands it to `configView`, which adds the lists; a config that does not load only loses them.
  assert.equal(ask("config-view").ok, true);
  assert.deepEqual(seen, ["loadConfig", ["configView", "store", { primary: "/primary", config: undefined }]]);
  seen.length = 0;
  assert.deepEqual(ask("permission-view"), { id: 1, ok: true, json: {} });
  assert.deepEqual(seen, ["loadConfig"], "no rules for a config that does not load");
});

test("serve: a bad line gets an ok:false reply and the worker goes on (AC-2)", () => {
  const deps = { version: "9.9.9" };
  const ask = (line) => handleRequest(line, { root: "/unused", deps });
  assert.deepEqual(ask('{"id":1,"op":"hello"}'), { id: 1, ok: true, json: { protocol: 5, version: "9.9.9" } });
  assert.deepEqual(ask("not json"), { id: null, ok: false, error: "not JSON" });
  assert.deepEqual(ask('{"id":2}'), { id: 2, ok: false, error: "op is required" });
  assert.deepEqual(ask('{"id":3,"op":"nope"}'), { id: 3, ok: false, error: "unknown op nope" });
  assert.deepEqual(ask('{"id":4,"op":"toString"}'), { id: 4, ok: false, error: "unknown op toString" });
  assert.deepEqual(ask('{"id":5,"op":"hello","args":[]}'), { id: 5, ok: false, error: "args must be an object" });
  const badKey = ask('{"id":6,"op":"runs","args":{"state":"x"}}');
  assert.equal(badKey.ok, false);
  assert.match(badKey.error, /unknown arg state/);
  assert.match(ask('{"id":8,"op":"runs","args":{"toString":"x"}}').error, /unknown arg toString/);
  assert.match(ask('{"id":12,"op":"supervisor-summary","args":{"foo":"bar"}}').error, /supervisor-summary: unknown arg foo/);
  assert.match(ask('{"id":9,"op":"constructor"}').error, /unknown op/);
  for (const op of ["hello", "panel-live", "panel-status", "panel-inbox", "panel-runs", "panel-runtime", "panel-sidebar", "merge-queue", "config-view", "config-page", "permission-view"]) assert.deepEqual(ask(`{"id":10,"op":"${op}","args":{"foo":true}}`), { id: 10, ok: false, error: `${op}: unknown arg foo` });
  assert.equal(ask('{"id":11,"op":"hello","args":{}}').ok, true);
  assert.equal(ask("[1]").ok, false);
  assert.equal(ask('{"id":7,"op":"hello"}').ok, true);
});

test("serve: a failure inside an op is a reply, not a crash (AC-2, AC-6)", () => {
  const exits = [];
  const real = process.exit;
  process.exit = (c) => exits.push(c);
  try {
    const reply = handleRequest('{"id":1,"op":"panel-live"}', { root: "/unused", deps: { loadConfig: () => { throw new Error("no config\nsecond line"); } } });
    assert.deepEqual(reply, { id: 1, ok: false, error: "no config" });
  } finally {
    process.exit = real;
  }
  assert.deepEqual(exits, []);
});

test("serve: the loop writes one line per request and stops at the end of input", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = serve({ input, output, root: "/unused", deps: { version: "1", assertKitIntact: () => true } });
  input.write('{"id":1,"op":"hello"}\n\nnope\n');
  input.end('{"id":2,"op":"hello"}');
  await done;
  output.end();
  const got = lines(output.read(output.readableLength).toString());
  assert.deepEqual(got.map((x) => [x.id, x.ok]), [[1, true], [null, false], [2, true]]);
});

test("serve: a replaced package stops the worker before any reply (AC-3)", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const exits = [];
  const errs = [];
  const kit = { start: { root: "/kit", ino: 1, retired: [] }, stat: () => ({ ino: 2 }), readdir: () => [], exit: (c) => exits.push(c), err: (m) => errs.push(m) };
  const done = serve({ input, output, root: "/unused", deps: { version: "1", kit } });
  input.end('{"id":1,"op":"hello"}\n');
  await done;
  output.end();
  assert.deepEqual(exits, [INSTALL_IN_PROGRESS_EXIT]);
  assert.equal(errs.length, 1);
  assert.equal(output.readableLength, 0);
});

test("serve: without --stdio the command prints its usage and exits 2 (AC-6)", (t) => {
  const { cli } = scratch(t);
  const r = cli(["engine", "serve"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /engine serve --stdio/);
});
