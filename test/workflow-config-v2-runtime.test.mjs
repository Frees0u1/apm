import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BY, HOMES, cli, lib, ok, profile, repo, runtimeGates, storeFor } from "./config-v2-cli-helper.mjs";

// The in-process pause and resume: the handler's arguments without its quota check and base refresh (the unloadable
// test in workflow-config-v2-cli.test.mjs starts the real command for those).
const pause = (root, opts) => lib(root, "pause", { by: BY, ...opts });
const resume = (root, opts) => lib(root, "resume", { by: BY, ...opts });

test("cli v2: pause stops admission, resume lifts it; hold, defer, rules, runtime ls and permission grants", () => {
  const root = repo("runtime");
  ok(profile(root, "new", ["default"]));
  ok(profile(root, "use", ["default"]));
  assert.match(ok(pause(root, { reason: "away", for: "1h" })), /dispatch paused \(pause-\w+\) until/);
  ok(pause(root, { provider: "agy", reason: "quota" }));
  // The engine's admission reads the pause (engine/admit.mjs).
  const gates = runtimeGates(storeFor(root));
  assert.match(gates.paused.all, /^away until .*, by alice$/);
  assert.match(gates.paused.providers.agy, /^quota, by alice$/);
  assert.match(ok(resume(root)), /resumed: dispatch/);
  assert.match(ok(cli(root, "runtime", "ls")), /dispatch on agy paused/);
  assert.match(ok(resume(root, { provider: "agy" })), /resumed: agy/);
  assert.equal(cli(root, "pause", "--provider", "agy", "--now").status, 2);
  assert.match(ok(cli(root, "pause", "--now", "--reason", "release freeze")), /dispatch stopped \(hard off\)/);
  const hardEntry = storeFor(root).runtime({ kind: "pause" }).find((e) => !e.provider);
  assert.equal(hardEntry.hard, true);
  assert.equal(hardEntry.drain, false);
  assert.equal(cli(root, "resume", "--restart-stopped", "--drop-stopped").status, 2);
  assert.match(ok(cli(root, "resume", "--drop-stopped")), /resumed: dispatch/);
  // A hold is a runtime entry the engine's admission refuses work on.
  assert.equal(cli(root, "hold", "40").status, 2);
  assert.match(ok(lib(root, "hold", "#40", { reason: "waiting on a provider decision", for: "2h", by: BY })), /hold/);
  assert.deepEqual(runtimeGates(storeFor(root)).held.map((h) => h.issue), [40]);
  assert.equal(JSON.parse(ok(lib(root, "runtimeList", { json: true, kind: "hold" }))).length, 1);
  assert.match(ok(lib(root, "unhold", "40", { by: BY })), /#40 no longer held/);
  assert.match(ok(lib(root, "unhold", "40", { by: BY })), /#40 was not held/);
  const noReason = cli(root, "defer", "12");
  assert.equal(noReason.status, 2);
  assert.match(ok(lib(root, "defer", "#12", { reason: "needs a size", untilLabel: "Size:*", by: BY })), /#12 deferred until labelled Size:\*/);
  assert.match(ok(lib(root, "ruleAdd", ["Size:S", "first,", "then", "M"].join(" "), { by: BY })), /rule: Size:S first, then M/);
  const entries = JSON.parse(ok(lib(root, "runtimeList", { json: true })));
  assert.deepEqual(entries.map((e) => e.kind).sort(), ["defer", "rule"]);
  assert.ok(entries.every((e) => e.by === "alice" && e.at));
  ok(lib(root, "runtimeRemove", entries.find((e) => e.kind === "rule").id, { kind: "rule", by: BY }));
  assert.match(ok(lib(root, "undefer", "12", { by: BY })), /no longer deferred/);
  assert.match(ok(lib(root, "runtimeList", {})), /no runtime entries/);
  assert.match(ok(lib(root, "grantAdd", { role: "implementer", pattern: "npm view *", reason: "#98", by: BY })), /implementer may run npm view \*/);
  const grants = JSON.parse(ok(cli(root, "permissions", "ls", "--json")));
  assert.equal(grants.length, 1);
  // A grant is outside every profile: switching profile keeps it.
  ok(profile(root, "new", ["frugal"], { from: "repo:frugal" }));
  ok(profile(root, "use", ["frugal"]));
  assert.equal(JSON.parse(ok(lib(root, "grantsList", { json: true }))).length, 1);
  assert.match(ok(lib(root, "grantRevoke", grants[0].id, { by: BY })), /revoked/);
  const eventsDir = path.join(HOMES.XDG_STATE_HOME, "apm", "acme-runtime", "events");
  const events = fs.readdirSync(eventsDir).map((f) => fs.readFileSync(path.join(eventsDir, f), "utf8")).join("");
  assert.match(events, /"type":"runtime.add"/);
  assert.match(events, /"type":"grant.revoke"/);
  assert.match(events, /"type":"profile.use"/);
});
