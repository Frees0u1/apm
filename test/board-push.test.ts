import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { boardStateFingerprint } from "../server/agents.ts";
import { createBoardHooks, type NudgeOpts } from "../server/board-hooks.ts";

function makeStateDir(t: test.TestContext, repo: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-board-fp-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, repo.replace("/", "-"));
  fs.mkdirSync(dir, { recursive: true });
  return { base, dir };
}

test("boardStateFingerprint: returns null when state dir is missing, ignores at-only updates, and detects real changes", (t) => {
  const missingBase = fs.mkdtempSync(path.join(os.tmpdir(), "apm-board-empty-"));
  t.after(() => fs.rmSync(missingBase, { recursive: true, force: true }));
  assert.equal(boardStateFingerprint("acme/widgets", missingBase), null);

  const { base, dir } = makeStateDir(t, "acme/widgets");
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ v: 1, repo: "acme/widgets", at: "2026-12-21T10:00:00Z", issues: [], prs: [] }));
  fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({ v: 1, at: "2026-12-21T10:00:00Z", runs: [] }));
  fs.writeFileSync(path.join(dir, "merge-queue.json"), JSON.stringify({ prs: [], holds: [] }));
  fs.writeFileSync(path.join(dir, "dispatch-order.json"), JSON.stringify({ v: 1, at: "2026-12-21T10:00:00Z", ready: [1], backlog: [] }));

  const fp1 = boardStateFingerprint("acme/widgets", base);
  assert.ok(typeof fp1 === "string" && fp1.length > 0);

  // Updating only `at` timestamps keeps the same fingerprint.
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ v: 1, repo: "acme/widgets", at: "2026-12-21T10:05:00Z", issues: [], prs: [] }));
  fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({ v: 1, at: "2026-12-21T10:05:00Z", runs: [] }));
  fs.writeFileSync(path.join(dir, "dispatch-order.json"), JSON.stringify({ v: 1, at: "2026-12-21T10:05:00Z", ready: [1], backlog: [] }));
  assert.equal(boardStateFingerprint("acme/widgets", base), fp1);

  // Changing board-visible content in snapshot.json changes the fingerprint.
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ v: 1, repo: "acme/widgets", at: "2026-12-21T10:06:00Z", issues: [{ number: 12 }], prs: [] }));
  const fp2 = boardStateFingerprint("acme/widgets", base);
  assert.notEqual(fp2, fp1);

  // Changing merge-queue.json changes the fingerprint.
  fs.writeFileSync(path.join(dir, "merge-queue.json"), JSON.stringify({ prs: [{ number: 44 }], holds: [] }));
  const fp3 = boardStateFingerprint("acme/widgets", base);
  assert.notEqual(fp3, fp2);
});

test("board hooks: supervisor turn, close, and permission resolve repo via metadata, labels, or supervisorOf fallback", async () => {
  const changed: string[] = [];
  const ticked: string[] = [];
  const boardNotified: { repo: string; events: string[] }[] = [];
  const nudged: { repo?: string; opts?: NudgeOpts }[] = [];
  const brokered: string[] = [];

  const hooks = createBoardHooks({
    repos: async () => ["acme/widgets", "acme/other"],
    supervisorOf: (repo) => (repo === "acme/widgets" ? "sup-legacy" : null),
    fingerprint: () => "fp-1",
    apmChanged: (repo) => changed.push(repo),
    lineTicked: (repo) => ticked.push(repo),
    notifyBoard: (repo, events) => boardNotified.push({ repo, events }),
    nudge: (repo, opts) => nudged.push({ repo, opts }),
    brokerNow: (repo) => brokered.push(repo),
  });

  // 1. New supervisor with metadata["apm.repo"].
  await hooks.onTurnAfter({ metadata: { "apm.role": "supervisor", "apm.repo": "acme/widgets" } });
  assert.deepEqual(changed, ["acme/widgets"]);
  assert.deepEqual(nudged, [{ repo: "acme/widgets", opts: { refreshGithub: true, signal: true } }]);

  // 2. Existing supervisor with labels["apm.repo"] only.
  await hooks.onCloseAfter({ metadata: { "apm.role": "supervisor" }, labels: { "apm.repo": "acme/other" } });
  assert.deepEqual(changed, ["acme/widgets", "acme/other"]);
  assert.deepEqual(nudged.at(-1), { repo: "acme/other", opts: undefined });

  // 3. Legacy supervisor matched by agent.id against supervisorOf(repo).
  await hooks.onPermissionBefore({ id: "sup-legacy", metadata: { "apm.role": "supervisor" } });
  assert.deepEqual(brokered, ["acme/widgets"]);

  // 4. Unrelated agent does nothing.
  await hooks.onTurnAfter({ id: "unrelated", metadata: {} });
  assert.equal(changed.length, 2);
  assert.equal(nudged.length, 2);
});

test("board hooks: onTick calls apmChanged and emits boardChanges only when fingerprint changes after the baseline tick", () => {
  const changed: string[] = [];
  const ticked: string[] = [];
  const boardNotified: { repo: string; events: string[] }[] = [];
  let currentFp: string | null = "fp-a";

  const hooks = createBoardHooks({
    repos: async () => ["acme/widgets"],
    supervisorOf: () => null,
    fingerprint: () => currentFp,
    apmChanged: (repo) => changed.push(repo),
    lineTicked: (repo) => ticked.push(repo),
    notifyBoard: (repo, events) => boardNotified.push({ repo, events }),
    nudge: () => {},
    brokerNow: () => {},
  });

  // First tick establishes the baseline without emitting a spurious boardChanges event.
  hooks.onTick("acme/widgets");
  assert.deepEqual(ticked, ["acme/widgets"]);
  assert.deepEqual(changed, ["acme/widgets"]);
  assert.equal(boardNotified.length, 0);

  // Idle tick with the same fingerprint emits no boardChanges event.
  hooks.onTick("acme/widgets");
  assert.equal(changed.length, 2);
  assert.equal(boardNotified.length, 0);

  // Tick with a changed fingerprint emits boardChanges for the repository.
  currentFp = "fp-b";
  hooks.onTick("acme/widgets");
  assert.equal(changed.length, 3);
  assert.deepEqual(boardNotified, [{ repo: "acme/widgets", events: [] }]);
});
