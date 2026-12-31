// mcp.servers: the settings.yml key, its validation and the engine start wiring. No real server, port or network:
// the memory backend stands in for Paseo, and the servers named here are never started.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { coherence, validateRuntimeEntry } from "../shared/config-schema.mjs";
import { machineProfilesDir, settingsPath } from "../workflow/lib/config/paths.mjs";
import { applyOverrides, explain, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { sessionMcpServers } from "../workflow/lib/engine/mcp-servers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

const SECRET = "s3cr3t-value-never-stored";
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

const SERVERS = {
  docs: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "APM_TEST_DOCS_AUTH" }, roles: ["implementer", "planner"] },
  tracker: { type: "stdio", command: "tracker-mcp", args: ["--quiet"], env: ["APM_TEST_TRACKER_TOKEN"] },
  off: { type: "sse", url: "http://127.0.0.1:1/sse", enabled: false },
};
const ENV = { APM_TEST_DOCS_AUTH: `Bearer ${SECRET}`, APM_TEST_TRACKER_TOKEN: SECRET };

function machine() {
  const env = { APM_CONFIG_HOME: tmp("apm-mcp-home-"), XDG_STATE_HOME: tmp("apm-mcp-state-"), HOME: "/nonexistent" };
  const root = tmp("apm-mcp-repo-");
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  const repoFile = (text) => fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), text);
  repoFile("maintainers: [alice]\nlabels: []\n");
  fs.mkdirSync(machineProfilesDir(env), { recursive: true });
  fs.writeFileSync(path.join(machineProfilesDir(env), "mine.yml"), "{}\n");
  const settings = (text) => fs.writeFileSync(settingsPath(env), `profiles: {default: mine}\n${text}`);
  return { env, repoFile, settings, store: new ConfigStore({ root, slug: "acme/widgets", env }) };
}

const YAML_SERVERS = `mcp:
  servers:
    docs: {type: http, url: "https://mcp.example.test/mcp", headers: {Authorization: APM_TEST_DOCS_AUTH}}
`;

test("AC-1: settings.yml and repos.<owner/repo> accept mcp.servers; the repo layer wins per server", () => {
  const m = machine();
  m.settings(`${YAML_SERVERS}repos:\n  acme/widgets:\n    mcp:\n      servers:\n        tracker: {type: stdio, command: tracker-mcp}\n`);
  const r = resolveConfig(m.store, { runtime: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(Object.keys(r.config.mcp.servers).sort(), ["docs", "tracker"]);
  assert.equal(explain(r, "mcp.servers").leaves["mcp.servers.docs.type"].at(-1).layer, "settings");
});

test("AC-1: the repository config and a profile refuse mcp and name settings.yml", () => {
  const m = machine();
  m.settings("");
  m.repoFile(`maintainers: [alice]\nlabels: []\n${YAML_SERVERS}`);
  const repo = resolveConfig(m.store, { runtime: false });
  assert.match(repo.errors.join("\n"), /mcp has its home in settings\.yml/);
  assert.equal(repo.config.mcp?.servers?.docs, undefined, "the refused value does not apply");
  m.repoFile("maintainers: [alice]\nlabels: []\n");
  fs.writeFileSync(path.join(machineProfilesDir(m.env), "mine.yml"), YAML_SERVERS);
  assert.match(resolveConfig(m.store, { runtime: false }).errors.join("\n"), /profile mine: mcp has its home in settings\.yml/);
});

test("AC-1: an old-layout repository file is refused too, and keeps no server", () => {
  const m = machine();
  fs.rmSync(settingsPath(m.env), { force: true });
  fs.mkdirSync(m.store.profilesDir, { recursive: true });
  fs.writeFileSync(m.store.activeFile, "");
  m.repoFile(`maintainers: [alice]\nlabels: []\n${YAML_SERVERS}`);
  const r = resolveConfig(m.store, { runtime: false, local: true });
  assert.match(r.errors.join("\n"), /mcp has its home in settings\.yml/);
  assert.equal(r.config.mcp?.servers?.docs, undefined);
});

test("AC-1: override add refuses mcp.*, and a stored one is ignored with a warning", () => {
  const entry = { id: "o1", kind: "override", at: "2026-12-06T10:00:00Z", by: "me", key: "mcp.servers.x", value: { type: "stdio", command: "x" } };
  assert.match(validateRuntimeEntry(entry).join("\n"), /mcp\.\* has its home in settings\.yml/);
  for (const key of ["mcp", "mcp.servers"]) assert.match(validateRuntimeEntry({ ...entry, key, value: {} }).join("\n"), /settings\.yml/);
  const { config, warnings } = applyOverrides({ runtime: () => [entry] }, {});
  assert.deepEqual(config, {});
  assert.match(warnings.join("\n"), /runtime o1: ignored override\. mcp\.\* has its home in settings\.yml.*apm-flow override rm o1/);
});

const errorsOf = (servers) => {
  const r = coherence({ mcp: { servers } });
  return r;
};
const schemaErrors = (servers) => {
  const m = machine();
  m.settings(`mcp:\n  servers: ${JSON.stringify(servers)}\n`);
  return resolveConfig(m.store, { runtime: false }).errors.join("\n");
};

test("AC-2: validation rejects a malformed entry with the reason", () => {
  assert.match(schemaErrors({ a: { type: "ws", url: "https://x.test" } }), /mcp\.servers\.a\.type: one of stdio, http, sse/);
  assert.match(schemaErrors({ a: { command: "x" } }), /mcp\.servers\.a\.type: required/);
  assert.match(errorsOf({ a: { type: "stdio" } }).join(), /mcp\.servers\.a: type stdio needs command/);
  assert.match(errorsOf({ a: { type: "http" } }).join(), /mcp\.servers\.a: type http needs url/);
  const both = errorsOf({ a: { type: "stdio", command: "x", url: "https://x.test" } }).join();
  assert.match(both, /mcp\.servers\.a\.url: not valid with type stdio/);
  assert.match(errorsOf({ a: { type: "sse", url: "https://x.test", command: "x" } }).join(), /mcp\.servers\.a\.command: not valid with type sse/);
  assert.match(errorsOf({ a: { type: "http", url: "ftp://x.test" } }).join(), /mcp\.servers\.a\.url: must be an http or https URL/);
  assert.match(errorsOf({ a: { type: "http", url: "not a url" } }).join(), /must be an http or https URL/);
  assert.match(schemaErrors({ a: { type: "stdio", command: "x", env: ["token=abc"] } }), /mcp\.servers\.a\.env\[0\]/);
  assert.match(schemaErrors({ a: { type: "http", url: "https://x.test", headers: { Authorization: "Bearer abc" } } }), /mcp\.servers\.a\.headers\.Authorization/);
  assert.match(schemaErrors({ "a/b": { type: "stdio", command: "x" } }), /the name "a\/b" must match/);
  assert.match(schemaErrors({ a: { type: "stdio", command: "x", roles: ["supervisor"] } }), /mcp\.servers\.a\.roles\[0\]/);
  assert.equal(schemaErrors({ a: { type: "stdio", command: "x", env: ["TOKEN_1"], roles: ["setup"] } }), "");
});

test("AC-2: a malformed entry stops config check", () => {
  const m = machine();
  m.settings("mcp:\n  servers:\n    a: {type: stdio}\n");
  assert.match(resolveConfig(m.store, { runtime: false }).errors.join("\n"), /type stdio needs command/);
});

test("AC-3: sessionMcpServers returns the selected roles' enabled servers with values from the environment", () => {
  const config = { mcp: { servers: SERVERS } };
  const impl = sessionMcpServers(config, "implementer", ENV);
  assert.deepEqual(impl.skipped, []);
  assert.deepEqual(impl.servers, {
    docs: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: `Bearer ${SECRET}` } },
    tracker: { type: "stdio", command: "tracker-mcp", args: ["--quiet"], env: { APM_TEST_TRACKER_TOKEN: SECRET } },
  });
  assert.deepEqual(Object.keys(sessionMcpServers(config, "verifier", ENV).servers), ["tracker"], "docs lists no verifier; off is disabled");
  assert.deepEqual(sessionMcpServers(config, "setup", ENV).servers, {}, "setup is not a default role");
  assert.deepEqual(sessionMcpServers({}, "implementer", ENV), { servers: {}, skipped: [] });
});

test("AC-4: a missing variable skips the server, names are recorded and no value is", () => {
  const config = { mcp: { servers: SERVERS } };
  const r = sessionMcpServers(config, "implementer", { APM_TEST_TRACKER_TOKEN: SECRET, APM_TEST_DOCS_AUTH: "" });
  assert.deepEqual(Object.keys(r.servers), ["tracker"]);
  assert.deepEqual(r.skipped, [{ server: "docs", variables: ["APM_TEST_DOCS_AUTH"] }]);
});

const withEnv = (vars, fn) => async (t) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  await fn(t);
};

const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));

test("AC-3, AC-4, AC-5: a start passes the servers to create(), records only names, and stores no value", withEnv({ APM_TEST_TRACKER_TOKEN: SECRET }, async (t) => {
  const { dir, mem, engine, built } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, mcp: { servers: { ...SERVERS, off: undefined } } };
  delete process.env.APM_TEST_DOCS_AUTH;
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  const [agent] = [...mem.agents.values()];
  assert.deepEqual(agent.spec.mcpServers, { tracker: { type: "stdio", command: "tracker-mcp", args: ["--quiet"], env: { APM_TEST_TRACKER_TOKEN: SECRET } } });
  const ev = readEvents(dir, { run: started[0].run }).filter((e) => e.kind === "run.mcp");
  assert.deepEqual(ev.map(({ kind, run, server, variables }) => ({ kind, run, server, variables })), [{ kind: "run.mcp", run: started[0].run, server: "docs", variables: ["APM_TEST_DOCS_AUTH"] }]);
  // The value is in the create spec only: never in the state directory, the binding, a prompt or a sent message.
  for (const f of files(dir)) assert.ok(!fs.readFileSync(f, "utf8").includes(SECRET), `${f} holds the secret`);
  assert.ok(!JSON.stringify(implementers.readBinding(filesState(dir), 12)).includes(SECRET));
  assert.ok(!JSON.stringify(built).includes(SECRET));
  assert.ok(!JSON.stringify(mem.sent).includes(SECRET));
  assert.ok(!agent.spec.prompt.includes(SECRET));
  assert.ok(!JSON.stringify(agent.metadata).includes(SECRET) && !JSON.stringify(agent.labels).includes(SECRET));
}));

// Each kind of thrown value that echoes the create options: an Error, a DOMException (getter-only message), a plain object.
const THROWN = {
  error: (text) => new Error(text),
  domException: (text) => new DOMException(text, "NetworkError"),
  plainObject: (text) => ({ message: text, code: "E_CLIENT" }),
  string: (text) => text,
};
for (const [kind, make] of Object.entries(THROWN)) {
  test(`AC-5: a create error that echoes a value is redacted before the run records it (${kind})`, withEnv(ENV, async (t) => {
    const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
    engine.config = { ...engine.config, mcp: { servers: SERVERS } };
    mem.create = (spec) => {
      throw make(`bad option ${JSON.stringify(spec.mcpServers)}`);
    };
    await tick(engine);
    const note = runs.readRun(dir, [...runs.listRuns(dir)][0].run).note;
    assert.match(note, /^start failed: bad option .*\[redacted\]/);
    for (const f of files(dir)) assert.ok(!fs.readFileSync(f, "utf8").includes(SECRET), `${f} holds the secret`);
  }));
}

test("AC-5: the redacted copy keeps what the start handling reads: a connection error is retried", withEnv(ENV, async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, mcp: { servers: SERVERS } };
  mem.create = (spec) => {
    throw new DOMException(`websocket disconnect while sending ${JSON.stringify(spec.mcpServers)}`, "NetworkError");
  };
  await tick(engine);
  const run = runs.readRun(dir, [...runs.listRuns(dir)][0].run);
  assert.equal(run.state, "starting");
  assert.match(run.note, /^waiting: start retry 1 of 2 after: .*\[redacted\]/);
  assert.ok(!JSON.stringify(run).includes(SECRET));
}));

test("AC-5: apm-flow config and config explain print variable names, never a value", withEnv(ENV, () => {
  const m = machine();
  m.settings(`mcp:\n  servers:\n    docs: {type: http, url: "https://mcp.example.test/mcp", headers: {Authorization: APM_TEST_DOCS_AUTH}}\n`);
  const r = resolveConfig(m.store, { runtime: false });
  const text = JSON.stringify([r.config, explain(r, "mcp.servers"), r.warnings, r.errors]);
  assert.ok(text.includes("APM_TEST_DOCS_AUTH"));
  assert.ok(!text.includes(SECRET));
}));

test("AC-6: without the key the create spec has no mcpServers and no run.mcp event", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const started = (await tick(engine)).started;
  const [agent] = [...mem.agents.values()];
  assert.equal("mcpServers" in agent.spec, false);
  assert.deepEqual(readEvents(dir, { run: started[0].run }).filter((e) => e.kind === "run.mcp"), []);
});

test("AC-6: the key does not change the binding's launch record, so a bound session is not replaced", withEnv(ENV, async (t) => {
  const launchOf = async (withKey) => {
    const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
    if (withKey) engine.config = { ...engine.config, mcp: { servers: SERVERS } };
    await tick(engine);
    return implementers.readBinding(filesState(dir), 12).agent.launch;
  };
  assert.deepEqual(await launchOf(true), await launchOf(false));
}));
