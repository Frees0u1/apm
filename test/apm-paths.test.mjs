import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configHome, preferencesPath, registryPath, stateBase, stateDirOf, xdgConfigBase, xdgStateBase } from "../server/apm-paths.mjs";
import { configHome as kitConfigHome, stateDirOf as kitStateDirOf } from "../workflow/lib/config/paths.mjs";
import { registryPath as kitRegistryPath } from "../workflow/lib/repos.mjs";
import { stateBase as boardStateBase } from "../server/agents.ts";
import { readRepoRegistry } from "../server/stats.ts";

const HOME = "/tmp/apm-paths-home";

test("apm-paths: unset values use the home directory", () => {
  const env = { HOME };
  assert.equal(xdgConfigBase(env), path.join(HOME, ".config"));
  assert.equal(xdgStateBase(env), path.join(HOME, ".local", "state"));
  assert.equal(configHome(env), path.join(HOME, ".config", "apm"));
  assert.equal(registryPath(env), path.join(HOME, ".config", "apm", "repositories.json"));
  assert.equal(stateBase(env), path.join(HOME, ".local", "state", "apm"));
  assert.equal(stateDirOf("Owner/repo", env), path.join(HOME, ".local", "state", "apm", "Owner-repo"));
});

test("apm-paths: the host preferences file is preferences.json in the config home", () => {
  assert.equal(preferencesPath({ HOME }), path.join(HOME, ".config", "apm", "preferences.json"));
  assert.equal(preferencesPath({ HOME, APM_CONFIG_HOME: "/tmp/apm-cfg" }), path.join("/tmp/apm-cfg", "preferences.json"));
});

test("apm-paths: absolute XDG values are used as given", () => {
  const env = { HOME, XDG_CONFIG_HOME: "/tmp/xdg-cfg", XDG_STATE_HOME: "/tmp/xdg-state" };
  assert.equal(configHome(env), path.join("/tmp/xdg-cfg", "apm"));
  assert.equal(registryPath(env), path.join("/tmp/xdg-cfg", "apm", "repositories.json"));
  assert.equal(stateBase(env), path.join("/tmp/xdg-state", "apm"));
  assert.equal(stateDirOf("o/r", env), path.join("/tmp/xdg-state", "apm", "o-r"));
});

test("apm-paths: a relative XDG value resolves against the current directory in every helper", () => {
  const env = { HOME, XDG_CONFIG_HOME: "rel/cfg", XDG_STATE_HOME: ".apm/tmp/state" };
  assert.equal(xdgConfigBase(env), path.resolve("rel/cfg"));
  assert.equal(configHome(env), path.resolve("rel/cfg", "apm"));
  assert.equal(registryPath(env), path.resolve("rel/cfg", "apm", "repositories.json"));
  assert.equal(stateBase(env), path.resolve(".apm/tmp/state", "apm"));
  assert.equal(stateDirOf("o/r", env), path.resolve(".apm/tmp/state", "apm", "o-r"));
  assert.ok(!stateDirOf("o/r", env).startsWith(HOME), "a scratch state value never reaches the home directory");
});

test("apm-paths: APM_CONFIG_HOME replaces the config base and leaves the state base alone", () => {
  const env = { HOME, APM_CONFIG_HOME: "/tmp/apm-home", XDG_CONFIG_HOME: "/tmp/xdg-cfg" };
  assert.equal(configHome(env), path.resolve("/tmp/apm-home"));
  assert.equal(registryPath(env), path.resolve("/tmp/apm-home", "repositories.json"));
  assert.equal(stateBase(env), path.join(HOME, ".local", "state", "apm"));
  assert.equal(configHome({ HOME, APM_CONFIG_HOME: "rel/home" }), path.resolve("rel/home"));
});

test("apm-paths: the kit and the board callers use the shared helpers", () => {
  const env = { HOME, XDG_CONFIG_HOME: "rel/cfg", XDG_STATE_HOME: "rel/state" };
  assert.equal(kitConfigHome(env), configHome(env));
  assert.equal(kitStateDirOf("o/r", env), stateDirOf("o/r", env));
  assert.equal(kitRegistryPath(env), registryPath(env));
  assert.equal(boardStateBase(env), stateBase(env));
});

test("apm-paths: the board registry reader follows a relative XDG_CONFIG_HOME like the kit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-paths-"));
  try {
    fs.mkdirSync(path.join(dir, "apm"));
    fs.writeFileSync(path.join(dir, "apm", "repositories.json"), JSON.stringify({ repos: [{ slug: "O/R", path: "/tmp/checkout" }] }));
    const relative = path.relative(process.cwd(), dir);
    assert.ok(!path.isAbsolute(relative));
    assert.deepEqual(await readRepoRegistry({ HOME, XDG_CONFIG_HOME: relative }), { "o/r": "/tmp/checkout" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
