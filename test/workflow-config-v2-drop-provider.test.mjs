import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { HOMES, cli, config, ok, profile, legacyRepo } from "./config-v2-cli-helper.mjs";

test("cli v2: profile drop-provider removes a provider everywhere in one write, refuses the last one, and prints a restore command", () => {
  const root = legacyRepo("dropprovider");
  ok(profile(root, "new", ["mixed"], { from: "repo:claude-only" }));
  ok(profile(root, "use", ["mixed"]));
  ok(profile(root, "edit", ["mixed"], { changes: JSON.stringify({ "dispatch.provider": "agy", "dispatch.providers": ["agy:gemini", "claude", "codex"], "dispatch.roles.implementer": ["agy:gemini", "claude"], "dispatch.roles.planner": "agy:gemini", "dispatch.roles.verifier": ["agy"], "review.providers": ["agy", "claude"] }) }));
  const file = path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "dropprovider", "profiles", "mixed.yml");
  const before = fs.readFileSync(file, "utf8");
  // The real command line once: the handler's output and the file it wrote.
  const out = ok(cli(root, "profile", "drop-provider", "agy"));
  const cfg = JSON.parse(ok(cli(root, "config", "--json"))).config;
  assert.deepEqual(cfg.dispatch.providers, ["claude", "codex"]);
  assert.equal(cfg.dispatch.provider, "claude");
  assert.deepEqual(cfg.dispatch.roles.implementer, ["claude"]);
  assert.equal(cfg.dispatch.roles.planner, undefined);
  assert.equal(cfg.dispatch.roles.verifier, undefined);
  assert.deepEqual(cfg.review.providers, ["claude"]);
  assert.match(ok(config(root, "check")), /config ok/);
  assert.match(ok(profile(root, "drop-provider", ["agy"])), /not used; nothing to do/);
  // The printed command puts every key back: the profile file is as it was.
  const restore = /restore: apm-flow profile edit mixed --changes '(.*)'/.exec(out)[1];
  ok(profile(root, "edit", ["mixed"], { changes: restore }));
  const effective = () => JSON.parse(ok(cli(root, "config", "--json"))).config.dispatch;
  const restored = effective();
  assert.deepEqual(restored.providers, ["agy:gemini", "claude", "codex"]);
  assert.deepEqual(restored.roles.planner, ["agy:gemini"]);
  assert.equal(restored.provider, "agy");
  assert.deepEqual(JSON.parse(ok(config(root, "get", "review.providers", { json: true }))), ["agy", "claude"]);
  // The last allowed provider is refused and the file stays as it is.
  ok(profile(root, "edit", ["mixed"], { changes: JSON.stringify({ "dispatch.provider": "claude", "dispatch.providers": ["claude"], "dispatch.roles.implementer": null, "dispatch.roles.planner": null, "dispatch.roles.verifier": null, "review.providers": ["claude"] }) }));
  const solo = fs.readFileSync(file, "utf8");
  const refused = profile(root, "drop-provider", ["claude"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only provider left/);
  assert.equal(fs.readFileSync(file, "utf8"), solo);
  assert.notEqual(before, solo);
});

test("cli v2: profile drop-provider refuses a role set by the repository config and a profile without dispatch.providers, and says why", () => {
  const root = legacyRepo("dropprovider2");
  ok(profile(root, "new", ["p"], { from: "repo:claude-only" }));
  ok(profile(root, "use", ["p"]));
  ok(profile(root, "edit", ["p"], { changes: JSON.stringify({ "dispatch.provider": "claude", "dispatch.providers": ["claude", "codex"] }) }));
  const exampleFile = path.join(root, ".github", "apm.example.yml");
  fs.writeFileSync(exampleFile, fs.readFileSync(exampleFile, "utf8").replace("dispatch:\n", "dispatch:\n  roles: { reviewer: [codex] }\n"));
  const file = path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "dropprovider2", "profiles", "p.yml");
  const before = fs.readFileSync(file, "utf8");
  // The reviewer role comes from the repository config: a profile write cannot remove it.
  const inherited = profile(root, "drop-provider", ["codex"]);
  assert.equal(inherited.status, 1);
  assert.match(inherited.stderr, /dispatch\.roles\.reviewer: set by the repository config[\s\S]*by PR/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // Without dispatch.providers the replacement for dispatch.provider is not in a list: the refusal says to set it.
  ok(profile(root, "edit", ["p"], { changes: JSON.stringify({ "dispatch.providers": null }) }));
  const solo = fs.readFileSync(file, "utf8");
  const noList = profile(root, "drop-provider", ["claude"]);
  assert.equal(noList.status, 1);
  assert.match(noList.stderr, /has no dispatch\.providers[\s\S]*set dispatch\.provider to another provider first/);
  assert.doesNotMatch(noList.stderr, /only provider left/);
  assert.equal(fs.readFileSync(file, "utf8"), solo);
});
