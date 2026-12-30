// Shared fixtures of the test/workflow-engine-cli-*.test.mjs files.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stateDirOf } from "../server/apm-paths.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { engineRead } from "../workflow/lib/engine/reads.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { stateDirFrom } from "./state-dir-helper.mjs";

export const CLI = path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs");

// A scratch repository, its own state directory and a gh stub that records calls and answers `[]`.
// `dir` is the state folder `apm-flow state` prints (stateDirOf with the test's own env), found in this process;
// it keeps the guard of stateDirFrom: an absolute path under the temporary folder.
export function scratch(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bin-"));
  t.after(() => [repo, state, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const log = path.join(bin, "calls.txt");
  // `gh api user` answers STUB_GH_LOGIN (fails when it is unset: not signed in); anything else answers `[]`.
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nif [ "$1 $2" = "api user" ]; then\n  [ -n "$STUB_GH_LOGIN" ] && echo "$STUB_GH_LOGIN" && exit 0\n  exit 1\nfi\necho '[]'\n`, { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  const env = { ...process.env, APM_CONFIG_HOME: path.join(state, "config"), XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const store = useLocalProfile(repo, { env });
  // A person at a terminal: no agent-session marker (npm test may itself run inside one), gh signed in as a maintainer.
  for (const k of ["PASEO_AGENT_ID", "APM_ROLE", "ANTIGRAVITY_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "APM_IDENTITY"]) delete env[k];
  env.STUB_GH_LOGIN = "alice";
  const runWith = (args, input = "") => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env, input });
    return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  };
  const run = (...args) => runWith(args);
  const slug = `local/${path.basename(repo)}`;
  const dir = stateDirFrom({ status: 0, stdout: stateDirOf(slug, env) });
  // What `apm-flow state` leaves behind (state.mjs stateDir): the folder with its logs/.
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  return { repo, dir, run, runWith, store, slug, env };
}

// The state folder the real `apm-flow state` prints: the one test that keeps this start checks `scratch` against it.
export const printedStateDir = (result) => stateDirFrom(result);

// `apm-flow engine <sub> ...` inside the test process: the same { out } the CLI prints, or the Error it exits on
// (`usage` is true for exit 2). flags: ["--json"]; options: { "--state": "lost" }; positional: the words after `engine <sub>`.
export function engineView(sub, dir, { flags = [], options = {}, positional = [] } = {}) {
  const flagSet = new Set(flags);
  return engineRead(sub, dir, {
    flag: (n) => flagSet.has(n),
    option: (n, fallback = null) => options[n] ?? fallback,
    positional: (from) => (from <= 2 ? positional : []),
  }, "engine");
}

// The stdout of an in-process read.
export const readOut = (sub, dir, args) => engineView(sub, dir, args).out;

export const stalled = (dir, key, question, extra = {}) => decisions.requestDecision(dir, {
  kind: "stalled", key, ref: { pr: 7 }, question,
  facts: { original: "codex/gpt-5", proposed: "the profile's choice when the run starts", quota: "codex available" },
  options: [{ id: "retry", label: "Run the verifier again", effect: "a fresh verifier run starts" }, { id: "hold", label: "Hold PR #7", effect: "a runtime hold" }],
  run: "r1", ...extra,
});
