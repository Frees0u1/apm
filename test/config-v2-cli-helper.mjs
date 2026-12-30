// Shared fixtures of the config-v2 command tests (workflow-config-v2-*.test.mjs). Import this file first: it points the
// config and state homes at temporary folders before any config module loads.
//
// A step that needs only the result of a command calls its library entry (workflow/lib/config/commands.mjs) in the test
// process, through `lib` or `profile`, and gets the same { status, stdout, stderr } shape that `cli` returns. A step that
// tests the command line itself (flag parsing, exit codes, handler work the library skips) still starts
// bin/apm-flow.mjs through `cli`.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const tmp =(p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// Every apm-flow here runs with its own config and state homes, never the real ones.
export const HOMES = { APM_CONFIG_HOME: tmp("apm-cli-home-"), XDG_STATE_HOME: tmp("apm-cli-state-"), APM_ACTOR: "alice" };
process.env.APM_CONFIG_HOME = HOMES.APM_CONFIG_HOME;
process.env.XDG_STATE_HOME = HOMES.XDG_STATE_HOME;
const { primaryRoot } = await import("../workflow/lib/config.mjs");
export const { loadConfig, identitySettings } = await import("../workflow/lib/config.mjs");
export const { runtimeGates } = await import("../workflow/lib/engine/admit.mjs");
export const { storeFor } = await import("../workflow/lib/config/runtime.mjs");
export const { stateDirOf } = await import("../workflow/lib/config/paths.mjs");
export const { stateOf } = await import("../workflow/lib/engine/state/index.mjs");
const v2 =await import("../workflow/lib/config/commands.mjs");
const { pinnedTo } = await import("../workflow/lib/engine/control.mjs");

const example =fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
// migrate asks GitHub about the label; a stub gh answers an empty list, so no test reaches the network.
const stubBin = tmp("apm-cli-gh-");
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
// The fake github.com origin of these repositories is redirected to a path that does not exist, so a fetch (resume
// refreshes the recorded base) fails at once and never reaches the network.
const NO_NETWORK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///apm-test-no-such-origin/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" };
export const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });
export function legacyRepo(name) {
  const root = repo(name);
  const store = storeFor(root);
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.activeFile, "");
  return root;
}

export function repo(name) {
  const root = tmp(`apm-cli-${name}-`);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${name}.git`], { cwd: root });
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), example);
  return root;
}
export const ok = (r) => {
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

// A library entry's result as the command line would end: { out } and { json } print, a usage error exits 2, any
// other error exits 1 with its message on stderr (bin/cli.mjs emit).
function inProcess(run) {
  try {
    const r = run();
    const stdout = r.json !== undefined ? `${JSON.stringify(r.json, null, 2)}\n` : r.out ? `${r.out}\n` : "";
    return { status: r.exit ?? 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.usage ? 2 : 1, stdout: "", stderr: `${e.message}\n` };
  }
}
// The actor every command records, as APM_ACTOR gives it to the child processes.
export const BY = "alice";
// A library entry of commands.mjs on the store of a repository: lib(root, "defer", "5", { reason: "x", by: BY }).
export const lib = (root, name, ...args) => inProcess(() => v2[name](storeFor(root), ...args));
// `apm-flow config get|explain <key> [--json]`, `config check` and `config --sources` with the primary checkout the handler passes.
export const config = (root, sub, key, { json = false } = {}) => {
  const store = storeFor(root);
  const primary = primaryRoot(root);
  return inProcess(() => {
    if (sub === "get") return v2.configGet(store, key, { json, primary });
    if (sub === "explain") return v2.configExplain(store, key, { json, primary });
    if (sub === "sources") return v2.configSources(store, { json, primary });
    if (sub === "check") return v2.configCheck(store, { json, primary, load: () => loadConfig(root) });
    return v2.configSchema();
  });
};
// `apm-flow profile <sub> ...args` with the options the handler passes (workflow/lib/cli/config.mjs, profile).
export const profile = (root, sub, args = [], opts = {}) => {
  const primary = primaryRoot(root);
  return inProcess(() => v2.profileCommand(storeFor(root), sub, args, { by: BY, primary, pinned: (dropped, target) => pinnedTo(target.stateDir, dropped), ...opts }));
};
