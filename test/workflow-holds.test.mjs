import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as holds from "../workflow/lib/holds.mjs";
import * as overseer from "../workflow/lib/overseer.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { watch } from "../workflow/lib/watch.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseConfig = parseConfig(template.replace("[octocat]", "[alice]")).config;

test("holds: duration parsing, add/update, expiry, pruning, release and overseer archive", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-holds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(holds.parseDuration("30s"), 30_000);
  assert.equal(holds.parseDuration("15m"), 15 * 60_000);
  assert.equal(holds.parseDuration("2h"), 2 * 3_600_000);
  assert.equal(holds.parseDuration("1.5h"), 90 * 60_000);
  assert.equal(holds.parseDuration("1d"), 86_400_000);
  assert.equal(holds.parseDuration("2H"), 2 * 3_600_000);
  for (const bad of ["", "0m", "-5m", "10", "10x", "abc", "100000000d", null]) assert.equal(holds.parseDuration(bad), null, String(bad));

  assert.throws(() => holds.addHolds(dir, ["77:land"], { reason: "   " }), /non-empty --reason/);
  assert.throws(() => holds.addHolds(dir, ["77:land"], { reason: "wait", forMs: 0 }), /positive duration/);

  const t0 = Date.parse("2026-12-05T10:00:00Z");
  holds.addHolds(dir, ["77:land", "63:land"], { reason: "waiting on verifier", id: "aaaa", now: t0 });
  assert.deepEqual([...holds.readHeldKeys(dir, t0)].sort(), ["63:land", "77:land"]);
  assert.equal(holds.earliestHoldExpiry(dir, t0), null);

  // Re-holding updates reason and expiry.
  holds.addHolds(dir, ["77:land"], { reason: "awaiting maintainer confirmation", forMs: 30 * 60_000, id: "aaaa", now: t0 + 1000 });
  const list = holds.readHolds(dir, t0 + 1000);
  const h77 = list.find((h) => h.key === "77:land");
  assert.equal(h77.reason, "awaiting maintainer confirmation");
  assert.equal(h77.until, new Date(t0 + 1000 + 30 * 60_000).toISOString());
  assert.equal(holds.earliestHoldExpiry(dir, t0 + 1000), t0 + 1000 + 30 * 60_000);
  assert.match(holds.formatHold(h77), /^77:land — awaiting maintainer confirmation \(since 2026-12-05T10:00Z, expires 2026-12-05T10:30Z\)$/);

  // Expired holds are excluded from readHolds and pruned by pruneHolds; gone signals are pruned unless newer than scannedAt.
  const tExpired = t0 + 31 * 60_000;
  assert.deepEqual([...holds.readHeldKeys(dir, tExpired)], ["63:land"]);
  holds.addHolds(dir, ["99:revise"], { reason: "fresh during scan", now: tExpired + 10_000 });
  const pruned = holds.pruneHolds(dir, new Set(["63:land"]), tExpired);
  assert.deepEqual(pruned.expired, ["77:land"]);
  assert.deepEqual(pruned.gone, []);
  assert.deepEqual([...holds.readHeldKeys(dir, tExpired)].sort(), ["63:land", "99:revise"]);

  // Once scannedAt is past the hold's creation time and the signal is not live, it is pruned as gone.
  const pruned2 = holds.pruneHolds(dir, new Set(["63:land"]), tExpired + 20_000);
  assert.deepEqual(pruned2.gone, ["99:revise"]);

  // Release removes existing holds and reports missing ones.
  assert.deepEqual(holds.releaseHolds(dir, ["63:land", "404:land"]), { released: ["63:land"], missing: ["404:land"] });
  assert.deepEqual(holds.readHolds(dir, tExpired + 20_000), []);

  // Corrupt hold file, non-string key, or invalid percent-encoded filename never crashes readHolds/pruneHolds.
  fs.mkdirSync(path.join(dir, holds.HOLDS), { recursive: true });
  fs.writeFileSync(path.join(dir, holds.HOLDS, "%bad"), "not-json");
  fs.writeFileSync(path.join(dir, holds.HOLDS, encodeURIComponent("87:land")), JSON.stringify({ key: null, reason: "bad key field", at: new Date(t0).toISOString() }));
  fs.writeFileSync(path.join(dir, holds.HOLDS, encodeURIComponent("88:land")), JSON.stringify({ key: "88:land", reason: "corrupt until", at: new Date(t0).toISOString(), until: "not-a-date" }));
  assert.equal(holds.readHolds(dir, t0).some((h) => h.key === "88:land"), false, "corrupt until treated as expired");
  assert.equal(holds.readHolds(dir, t0).some((h) => h.key === "87:land"), true, "filename key wins over corrupt JSON key");
  assert.equal(holds.readHolds(dir, t0).some((h) => h.key === "%bad"), true);
  holds.pruneHolds(dir, new Set(), t0 + 1000);
  assert.equal(holds.readHolds(dir, t0 + 1000).length, 0);

  // A new overseer claim moves holds/ aside into previous/ alongside acks/.
  holds.addHolds(dir, ["77:land"], { reason: "hold me", id: "aaaa", now: t0 });
  const claim = overseer.claimOverseer(dir, { id: "bbbb", now: t0 + 1000 });
  assert.ok(claim.archived.some((f) => f.endsWith("holds")));
  assert.equal(holds.readHolds(dir, t0 + 1000).length, 0);
});

test("watch: skips held signals while still waking on unrelated signals, newer signals on same PR, ended agents, release and expiry", async (t) => {
  const saved = process.env.XDG_STATE_HOME;
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  process.env.XDG_STATE_HOME = stateRoot;
  t.after(() => {
    process.env.XDG_STATE_HOME = saved;
    fs.rmSync(stateRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const config = { ...baseConfig, root };
  const dir = stateDir(root);
  const mkPr = (number, issue) => ({
    number, title: `PR ${number}`, isDraft: false, author: { login: "bot" },
    headRefOid: "sha1", headRefName: `agent/issue-${issue}`, baseRefName: "main", isCrossRepository: false, labels: [],
  });
  const approve = { body: "", at: "2026-12-05T10:00:00Z", login: "alice", approved: true, commit: "sha1" };
  const feedback = { body: "please fix this", at: "2026-12-05T10:05:00Z", login: "alice" };

  // 1. PR #77 land is held; unrelated PR #80 land still wakes watch immediately.
  holds.addHolds(dir, ["77:land"], { reason: "awaiting maintainer confirmation", now: Date.now() - 5_000 });
  const ghUnrelated = {
    openIssues: () => [],
    openPrs: () => [mkPr(77, 1), mkPr(80, 2)],
    prItems: () => [approve],
    issueItems: () => [],
  };
  const w1 = await watch(config, ghUnrelated, [], { intervalMs: 1 });
  assert.match(w1, /PR #80 land \(ack 80:land\)/);
  assert.doesNotMatch(w1, /77:land/);

  // 2. PR #77 land is held, but a newer signal (77:revise after head moves) on the same PR wakes watch and prunes 77:land.
  const ghNewerSignal = {
    openIssues: () => [],
    openPrs: () => [{ ...mkPr(77, 1), headRefOid: "sha2" }],
    prItems: () => [approve, feedback],
    issueItems: () => [],
  };
  const w2 = await watch(config, ghNewerSignal, [], { intervalMs: 1 });
  assert.match(w2, /PR #77 revise \(ack 77:revise\)/);
  assert.equal(holds.readHolds(dir).length, 0);

  // 3. PR #77 land is held; watch still wakes for an ended spawned worker.
  holds.addHolds(dir, ["77:land"], { reason: "waiting on verifier" });
  fs.writeFileSync(path.join(dir, "agents.md"), `#75 implementer running -> report · since ${new Date().toISOString()} · id:a1 · pid:999999\n`);
  const ghHeldOnly = {
    openIssues: () => [{ number: 75, title: "work", labels: [{ name: "Working" }] }],
    openPrs: () => [mkPr(77, 1)],
    prItems: () => [approve],
    issueItems: () => [],
  };
  const w3 = await watch(config, ghHeldOnly, [], { intervalMs: 1 });
  assert.match(w3, /^agent ended: #75 implementer/);
  fs.rmSync(path.join(dir, "agents.md"), { force: true });

  // 4. Releasing the hold during a running watch wakes it on the next pass.
  let passes = 0;
  const w4 = await watch(config, ghHeldOnly, [], {
    intervalMs: 1,
    guard: () => {
      if (++passes === 2) holds.releaseHolds(dir, ["77:land"]);
    },
  });
  assert.equal(passes, 2);
  assert.match(w4, /PR #77 land \(ack 77:land\)/);

  // 5. Timed hold wakes promptly on expiry even when intervalMs is large.
  const started = Date.now();
  holds.addHolds(dir, ["77:land"], { reason: "brief wait", forMs: 80, now: started });
  const w5 = await watch(config, ghHeldOnly, [], { intervalMs: 60_000 });
  assert.match(w5, /PR #77 land \(ack 77:land\)/);
  assert.ok(Date.now() - started < 5_000, "woke promptly on hold expiry instead of waiting full intervalMs");
  assert.equal(holds.readHolds(dir).length, 0, "expired hold was pruned");
});

test("cli: hold, hold release, hold list, ack clearing hold, and status surfacing held signals", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-bin-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-state-"));
  t.after(() => {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"));
  fs.writeFileSync(path.join(repo, ".github", "apm.yml"), template.replace("[octocat]", "[alice]"));

  const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });

  const id = /overseer (\w+) online/.exec(run("overseer", "claim").stdout)[1];

  // Usage & validation checks.
  assert.equal(run("hold", "--help").status, 0);
  assert.equal(run("hold", "77:land").status, 2); // missing --reason
  assert.equal(run("hold", "badkey", "--reason", "x").status, 2);
  assert.equal(run("hold", "77:land", "--reason", "x", "--for", "bogus").status, 2);
  assert.equal(run("hold", "77:land", "--reason", "x", "--id", "nope").status, 5);
  assert.equal(run("hold", "77:land", "--reason", "x").status, 5, "while an overseer is online, only it holds");

  // Hold two signals: one with expiry, one without.
  const h1 = run("hold", "--id", id, "77:land", "--reason", "awaiting maintainer confirmation", "--for", "2h");
  assert.equal(h1.status, 0, h1.stderr);
  assert.match(h1.stdout, /held 77:land until /);

  const h2 = run("hold", "--id", id, "#63:land", "--reason", "waiting for verifier");
  assert.equal(h2.status, 0, h2.stderr);
  assert.match(h2.stdout, /held 63:land:/);

  // hold list works without --id (read-only), both text and --json, and rejects stray args.
  assert.equal(run("hold", "list", "extra").status, 2);
  const listText = run("hold", "list");
  assert.equal(listText.status, 0, listText.stderr);
  assert.match(listText.stdout, /77:land — awaiting maintainer confirmation/);
  assert.match(listText.stdout, /63:land — waiting for verifier/);

  const listJson = JSON.parse(run("hold", "list", "--json").stdout);
  assert.equal(listJson.length, 2);
  assert.equal(listJson.find((h) => h.key === "77:land").reason, "awaiting maintainer confirmation");

  // status surfaces held signals in text and --json.
  const stText = run("status", "--fast");
  assert.equal(stText.status, 0, stText.stderr);
  assert.match(stText.stdout, /Held signals:/);
  assert.match(stText.stdout, /77:land — awaiting maintainer confirmation/);
  assert.match(stText.stdout, /63:land — waiting for verifier/);

  const stJson = JSON.parse(run("status", "--fast", "--json").stdout);
  assert.equal(stJson.held.length, 2);

  // acking a held signal clears its hold.
  const ackRes = run("ack", "--id", id, "63:land");
  assert.equal(ackRes.status, 0, ackRes.stderr);
  const afterAck = JSON.parse(run("hold", "list", "--json").stdout);
  assert.deepEqual(afterAck.map((h) => h.key), ["77:land"]);

  // hold release requires claim id and releases the remaining hold.
  assert.equal(run("hold", "release", "77:land").status, 5);
  assert.equal(run("hold", "release", "--id", "nope", "77:land").status, 5);
  const rel = run("hold", "release", "--id", id, "77:land");
  assert.equal(rel.status, 0, rel.stderr);
  assert.match(rel.stdout, /released 77:land/);
  assert.match(run("hold", "list").stdout, /no held signals/);

  // Full status (without --fast) prunes gone holds against live GitHub signals.
  const hGone = run("hold", "--id", id, "99:land", "--reason", "old signal");
  assert.equal(hGone.status, 0, hGone.stderr);
  const fullSt = JSON.parse(run("status", "--json").stdout);
  assert.equal(fullSt.held.length, 0);
  assert.match(run("hold", "list").stdout, /no held signals/);
});
