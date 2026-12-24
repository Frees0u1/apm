// A repository that leaves the board settings leaves no key in any per-repo map of the server. Temporary directories
// and fakes only: no port, no socket, no real gh.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { forgetRepo as forgetAgents, repoSnapshot } from "../server/agents.ts";
import { createBoardHooks } from "../server/board-hooks.ts";
import { forgetRemoved } from "../server/forget-repo.ts";
import { gh, tokenKeys, useFetch, useRun } from "../server/gh.ts";
import { createIntakeAgent } from "../server/intake-agent.ts";
import { createIntakeContext, type Api, type IntakeDeps } from "../server/intake-context.ts";
import { createIntakeFiling } from "../server/intake-filing.ts";
import { createIntakeReconcile } from "../server/intake-reconcile.ts";
import { createLineReader } from "../server/line.ts";

const restore: (() => void)[] = [];
const dirs: string[] = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("forgetRemoved calls every forgetter once for each removed repository, whatever the case (AC-4)", () => {
  const seen: string[] = [];
  const a = (r: string) => seen.push(`a:${r}`);
  const b = (r: string) => seen.push(`b:${r}`);
  forgetRemoved(["acme/one", "Acme/Two", "acme/three"], ["ACME/ONE", "acme/new"], [a, b]);
  assert.deepEqual(seen, ["a:Acme/Two", "b:Acme/Two", "a:acme/three", "b:acme/three"]);
  seen.length = 0;
  forgetRemoved(["acme/one"], ["acme/one", "acme/two"], [a]);
  assert.deepEqual(seen, [], "a repository that stays is not forgotten");
  forgetRemoved(["acme/one", "ACME/one"], [], [a]);
  assert.deepEqual(seen, ["a:acme/one"], "one call for a repository listed twice");
});

test("agents: forgetRepo drops the parsed files of the repository's state directory and keeps the others (AC-1)", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-forget-agents-"));
  dirs.push(base);
  const at = new Date().toISOString();
  const write = (repo: string, label: string) => {
    const dir = path.join(base, repo.replace("/", "-"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "snapshot.json");
    fs.writeFileSync(file, JSON.stringify({ v: 1, repo, at, issues: [], prs: [], label }));
    fs.utimesSync(file, 1000, 1000);
    return file;
  };
  const one = write("acme/one", "AAAA");
  const two = write("acme/two", "BBBB");
  const label = (repo: string) => (repoSnapshot(repo, 60_000, base, Date.parse(at)) as unknown as { label: string } | null)?.label;
  assert.equal(label("acme/one"), "AAAA");
  assert.equal(label("acme/two"), "BBBB");
  // Same size and mtime: only a cache that still holds the parsed file answers with the old text.
  for (const [file, next] of [[one, "CCCC"], [two, "DDDD"]] as const) {
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/"label":"\w+"/, `"label":"${next}"`));
    fs.utimesSync(file, 1000, 1000);
  }
  assert.equal(label("acme/one"), "AAAA", "cached");
  forgetAgents("ACME/One", base);
  assert.equal(label("acme/one"), "CCCC", "read again after the forget");
  assert.equal(label("acme/two"), "BBBB", "the other repository keeps its cache");
});

test("line: forgetRepo drops the served entry of the repository only (AC-1)", async () => {
  const reader = createLineReader({ stateDir: () => null, read: () => null, identity: () => null, snapshot: () => null, log: () => {}, cli: async () => ({}), now: () => Date.parse("2026-12-10T00:00:00Z") });
  // The served identity is the one of the live line's file (`lineAt`).
  await reader.lineAt("acme/one", "2026-12-10T00:00:00Z");
  await reader.lineAt("acme/two", "2026-12-10T00:00:00Z");
  assert.equal(reader.servedIdentity("acme/one"), null);
  reader.forgetRepo("acme/one");
  assert.equal(reader.servedIdentity("acme/one"), undefined);
  assert.equal(reader.servedIdentity("acme/two"), null);
});

test("board hooks: forgetRepo drops the last fingerprint, so a returning repository raises no change (AC-1)", () => {
  const notified: string[] = [];
  let fp: string | null = "a";
  const hooks = createBoardHooks({
    repos: async () => [], supervisorOf: () => null, fingerprint: () => fp, apmChanged: () => {}, lineTicked: () => {},
    notifyBoard: (repo: string) => void notified.push(repo), nudge: () => {}, brokerNow: () => {},
  } as never);
  hooks.onTick("acme/one");
  hooks.onTick("acme/two");
  fp = "b";
  hooks.forgetRepo("acme/one");
  hooks.onTick("acme/one");
  hooks.onTick("acme/two");
  assert.deepEqual(notified, ["acme/two"], "the forgotten repository has no earlier fingerprint to differ from");
});

function intakeRig() {
  const deps = { settings: async () => ({ repos: [] }), now: () => Date.now(), gh: async () => "" } as unknown as IntakeDeps;
  const ctx = createIntakeContext(deps);
  const agent = createIntakeAgent(ctx);
  const rec = createIntakeReconcile(ctx, agent, createIntakeFiling(ctx, agent));
  const synced = { title: "t", issueType: null, githubState: "open" as const, state: null };
  return { ctx, rec, synced };
}

test("intake: forgetRepo drops rows, synced issues, versions and cleared marks of the repository only (AC-1)", () => {
  const { ctx, synced } = intakeRig();
  const row = (id: string, repo: string) => ({ id, repo, number: 7, status: "filed" }) as never;
  ctx.rows.set("r1", row("r1", "Acme/One"));
  ctx.rows.set("r2", row("r2", "acme/two"));
  ctx.setSynced("Acme/One", 7, synced);
  ctx.setSynced("acme/two", 7, synced);
  ctx.cleared.set("c1", { repo: "acme/one", attempt: 1 });
  ctx.cleared.set("c2", { repo: "acme/two", attempt: 1 });
  ctx.forgetRepo("acme/ONE");
  assert.deepEqual([...ctx.rows.keys()], ["r2"]);
  assert.deepEqual([...ctx.synced.keys()], ["acme/two#7"]);
  assert.deepEqual([...ctx.syncVer.keys()], ["acme/two#7"]);
  assert.deepEqual([...ctx.cleared.keys()], ["c2"]);
});

test("intake: the reconcile prunes syncVer together with synced once a filed row has left (AC-5)", async () => {
  const { ctx, rec, synced } = intakeRig();
  ctx.setSynced("acme/one", 7, synced);
  assert.equal(ctx.syncVer.size, 1);
  assert.equal(ctx.synced.size, 1);
  await rec.reconcile({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } } as unknown as Api);
  assert.equal(ctx.synced.size, 0);
  assert.equal(ctx.syncVer.size, 0, "the version went with its issue");
});

test("gh: a changed ghUser drops the old token promise and asks gh for the new account; no real gh runs (AC-3)", async () => {
  restore.push(useFetch(async () => ({ ok: true, status: 200, text: async () => "{}" })));
  const asked: string[] = [];
  restore.push(useRun(async (_path, args) => { asked.push(args[args.length - 1]); return { stdout: `tok-${args[args.length - 1]}\n` }; }));
  const path = "/fake/gh";
  await gh(["api", "repos/a/b"], undefined, { ghUser: "alice", ghPath: path });
  await gh(["api", "repos/a/b"], undefined, { ghUser: "alice", ghPath: path });
  assert.deepEqual(asked, ["alice"], "one token read for the same account");
  assert.deepEqual(tokenKeys(), [`${path}\0alice`]);
  await gh(["api", "repos/a/b"], undefined, { ghUser: "bob", ghPath: path });
  assert.deepEqual(asked, ["alice", "bob"]);
  assert.deepEqual(tokenKeys(), [`${path}\0bob`], "the old account's key is gone");
});

test("intake: forgetRepo publishes the shortened list to an open Requests subscriber", () => {
  const { ctx } = intakeRig();
  ctx.rows.set("r1", { id: "r1", repo: "acme/one", number: null, status: "drafting", startedAt: "" } as never);
  const seen: number[] = [];
  ctx.subscribers.add((rows) => void seen.push(rows.length));
  ctx.forgetRepo("acme/two");
  assert.deepEqual(seen, [], "nothing of the repository was listed: no push");
  ctx.forgetRepo("acme/one");
  assert.deepEqual(seen, [0]);
});

test("intake: a reconcile drops rows and cleared marks of a repository that left the settings while it ran", async () => {
  const { ctx, rec } = intakeRig();
  ctx.rows.set("r1", { id: "r1", repo: "acme/gone", number: 7, status: "filed", startedAt: "" } as never);
  ctx.cleared.set("c1", { repo: "acme/gone", attempt: 1 });
  ctx.setSynced("acme/gone", 7, { title: "t", issueType: null, githubState: "open", state: null });
  await rec.reconcile({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) } } as unknown as Api);
  assert.equal(ctx.rows.size, 0);
  assert.equal(ctx.cleared.size, 0);
  assert.equal(ctx.synced.size, 0);
  assert.equal(ctx.syncVer.size, 0);
});
