// The board lists answer from caches: the login, each repository's config and the run records. A fake `gh`
// script stands in for GitHub: it logs every call, and files in its directory hold it, fail it or change what it says.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { settingsSchema, GH_SIGNED_OUT, type Settings } from "../shared/contracts.ts";
import { approvePr, issuePreview, listIssues, listPrs, noticeSnapshot, prPreview, requestChangesPr, selfApprovePr, warmListReads } from "../server/board.ts";
import { useStore } from "../server/config.ts";
import { cachedLogin } from "../server/gh.ts";
import { clearWorkflowCache, forgetWorkflow, listWorkflow, peekWorkflow, readWorkflows, repoWorkflow } from "../server/workflow.ts";
import { forgetFormats, repoFormats } from "../server/formats.ts";

const SCRIPT = `#!/bin/sh
D="$FAKE_GH_DIR"
# The repository has only the new config file: the board's probe of the old path (for W2) is a 404. It is answered
# before the call is numbered and logged, so the counts and the holds below stay one per config read.
case "$2" in repos/*/contents/.github/apm.example.yml) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;; esac
# Take a number first, with an atomic mkdir, then log the call: counting the log after an append let two overlapping
# calls swap numbers, so a held call could wait on the wrong hold file. No lock, so a killed call blocks nothing.
n=1
while ! mkdir "$D/n.$n" 2>/dev/null; do n=$((n + 1)); done
echo "$*" >> "$D/calls"
trap 'touch "$D/done.$n"' EXIT
LOGIN=$(cat "$D/login")
CONTENTS=$(cat "$D/contents")
AUTHOR=$(cat "$D/prauthor")
FAIL=""
if [ -e "$D/fail" ]; then FAIL=$(cat "$D/fail"); fi
while [ -e "$D/hold" ] || [ -e "$D/hold.$n" ]; do sleep 0.02; done
if [ -n "$FAIL" ]; then echo "$FAIL" >&2; exit 1; fi
case "$1 $2" in
  "api user") echo "$LOGIN" ;;
  "pr comment") ;;
  "pr list") echo '[]' ;;
  "issue list") case "$*" in *--label*) echo '[]' ;; *) cat "$D/issues" ;; esac ;;
  "api graphql") if [ -e "$D/graphql" ]; then cat "$D/graphql"; else echo "graphql refused" >&2; exit 1; fi ;;
  "issue view") echo '{"body":"per-item body","comments":[]}' ;;
  "api -X") echo '{}' ;;
  *) case "$2" in
    repos/*/contents/*) echo "$CONTENTS" ;;
    repos/*/pulls/*) echo "{\\"head\\":{\\"sha\\":\\"abc\\"},\\"user\\":{\\"login\\":\\"$AUTHOR\\"},\\"state\\":\\"open\\"}" ;;
    *) echo "unexpected: $*" >&2; exit 1 ;;
  esac ;;
esac
`;
const CONFIG = (maintainer: string) => `maintainers:\n  - ${maintainer}\napproveCommand: /approve\n`;

const dirs: string[] = [];
let n = 0;

// A fresh rig per test: its own gh path (so its own login cache key) and its own repository (so its own config cache).
function rig(opts: { snapshot?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-lists-"));
  dirs.push(dir);
  const ghPath = path.join(dir, "gh");
  fs.writeFileSync(ghPath, SCRIPT, { mode: 0o755 });
  const repo = `acme/lists${n++}`;
  const put = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  put("calls", ""); put("issues", "[]"); put("login", "alice"); put("contents", CONFIG("boss")); put("prauthor", "alice");
  process.env.FAKE_GH_DIR = dir;
  const values: Settings = { ...settingsSchema.parse({}), repos: [repo], ghPath };
  useStore({ read: async () => ({ status: "valid", values }) } as never);
  if (opts.snapshot) {
    process.env.XDG_STATE_HOME = path.join(dir, "state");
    const state = path.join(dir, "state", "apm", repo.replace("/", "-"));
    fs.mkdirSync(state, { recursive: true });
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(state, "snapshot.json"), JSON.stringify({
      v: 1, repo, at,
      issues: [{ number: 5, title: "An issue", body: "", labels: [{ name: "Working" }], updated_at: at, items: [], complete: true }],
      prs: [{
        number: 7, title: "A PR", isDraft: false, headRefName: "agent/issue-5", headRefOid: "abc", baseRefName: "main", author: { login: "boss" },
        labels: [{ name: "PendingReview" }], updated_at: at, comments: [], reviewItems: [], complete: true,
      }],
    }));
  }
  const calls = (match?: RegExp) => fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter((l) => l && (!match || match.test(l)));
  const done = (k: number) => fs.existsSync(path.join(dir, `done.${k}`));
  return { dir, repo, values, put, calls, done, hold: (name = "hold") => put(name, ""), release: (name = "hold") => fs.rmSync(path.join(dir, name), { force: true }) };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The deadline uses performance.now(): the Date mock below freezes Date.now(), which would make a wait never end.
const until = async (what: string, ok: () => boolean, ms = 4000) => {
  const end = performance.now() + ms;
  while (!ok()) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`);
    await pause(10);
  }
};
// The time mock moves Date only, so the polling above still runs on real timers.
const clock = () => mock.timers.enable({ apis: ["Date"], now: Date.now() });
const later = (ms: number) => mock.timers.tick(ms);
const within = <T>(p: Promise<T>, ms = 2000) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("did not return in time")), ms))]);

afterEach(async () => {
  mock.timers.reset();
  delete process.env.XDG_STATE_HOME;
  // A background gh may still be ending and writing its marker file.
  await pause(150);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("a wait with the Date mock on and a condition that never holds fails within its limit", async () => {
  clock();
  const started = performance.now();
  await assert.rejects(until("a marker", () => false, 100), /timed out waiting for a marker/);
  assert.ok(performance.now() - started < 2000);
});

test("warm caches and a fresh, complete snapshot: both lists make no gh call, also when the caches are old and the refresh is held (AC-1)", async () => {
  const t = rig({ snapshot: true });
  clock();
  assert.equal((await listPrs()).items.length, 1);
  assert.equal((await listIssues()).items.length, 1);
  const cold = t.calls().length;
  assert.ok(cold >= 2, "the cold read asked for the login and the config");
  // Fresh caches: nothing is asked at all.
  await listPrs();
  await listIssues();
  await pause(100);
  assert.equal(t.calls().length, cold);
  // Past 60 s the lists still return at once; the refreshes start behind them and are held here.
  later(61_000);
  t.hold();
  assert.equal((await within(listPrs())).items.length, 1);
  assert.equal((await within(listIssues())).items.length, 1);
  await until("the background refreshes", () => t.calls().length > cold);
  t.release();
});

test("cold caches: the login read and the config reads start together (AC-2)", async () => {
  const t = rig({ snapshot: true });
  t.hold();
  const list = listPrs();
  await until("both reads to start", () => t.calls(/^api user/).length === 1 && t.calls(/contents/).length === 1);
  t.release();
  assert.equal((await list).items.length, 1);
});

test("concurrent callers share one login read; a changed ghPath does not return the earlier login; a failed read is tried again (AC-3)", async () => {
  const t = rig();
  t.hold();
  const reads = [cachedLogin(), cachedLogin(), cachedLogin()];
  await until("the read", () => t.calls(/^api user/).length >= 1);
  t.release();
  assert.deepEqual(await Promise.all(reads), ["alice", "alice", "alice"]);
  assert.equal(t.calls(/^api user/).length, 1);
  assert.equal(await cachedLogin(), "alice");
  assert.equal(t.calls(/^api user/).length, 1, "kept");
  // Another gh program: the key changed, so the answer is read again at once.
  const other = path.join(t.dir, "gh2");
  fs.copyFileSync(path.join(t.dir, "gh"), other);
  fs.chmodSync(other, 0o755);
  t.put("login", "dave");
  t.values.ghPath = other;
  assert.equal(await cachedLogin(), "dave");
  // A failure is not kept.
  t.put("login", "erin");
  t.put("fail", "boom");
  t.values.ghPath = path.join(t.dir, "gh");
  await assert.rejects(cachedLogin(), /boom/);
  fs.rmSync(path.join(t.dir, "fail"));
  assert.equal(await cachedLogin(), "erin");
});

test("a slower login read for older settings does not replace the newer one", async () => {
  const t = rig();
  const other = path.join(t.dir, "gh2");
  fs.copyFileSync(path.join(t.dir, "gh"), other);
  fs.chmodSync(other, 0o755);
  const first = t.values.ghPath;
  t.hold("hold.1");
  const slow = cachedLogin();
  await until("the first read", () => t.calls().length === 1);
  t.values.ghPath = other;
  t.put("login", "bob");
  assert.equal(await cachedLogin(), "bob");
  t.release("hold.1");
  await until("the slow read to end", () => t.done(1));
  await pause(50);
  await slow;
  const asked = t.calls().length;
  assert.equal(await cachedLogin(), "bob", "the current settings still have their login");
  assert.equal(t.calls().length, asked, "and it came from the cache");
  assert.notEqual(first, other);
});

test("a background refresh that fails as signed out drops the login; another failure keeps it and tries again (AC-4)", async () => {
  const t = rig();
  clock();
  assert.equal(await cachedLogin(), "alice");
  later(61_000);
  t.put("fail", "boom");
  assert.equal(await cachedLogin(), "alice", "the old login at once");
  await until("the refresh", () => t.done(2));
  await pause(50);
  assert.equal(await cachedLogin(), "alice", "kept after another failure");
  await until("the retry", () => t.done(3));
  t.put("fail", "To get started with GitHub CLI, please run:  gh auth login");
  await pause(50);
  assert.equal(await cachedLogin(), "alice");
  await until("the signed-out refresh", () => t.done(4));
  await pause(50);
  await assert.rejects(cachedLogin(), (e: Error) => e.message === GH_SIGNED_OUT);
});

test("Approve, Request changes and self-approve read the login fresh while the cache is warm (AC-5)", async () => {
  const t = rig();
  assert.equal(await cachedLogin(), "alice");
  const logins = () => t.calls(/^api user/).length;
  t.put("login", "carol");
  let before = logins();
  await approvePr(t.repo, 3, "abc");
  assert.equal(logins(), before + 1);
  before = logins();
  await requestChangesPr(t.repo, 3, "abc", "please fix this");
  assert.equal(logins(), before + 1);
  t.put("prauthor", "carol");
  before = logins();
  await selfApprovePr(t.repo, 3, "abc");
  assert.equal(logins(), before + 1);
  assert.equal(await cachedLogin(), "alice", "the lists still use the kept one");
});

test("the list config read returns the last value, refreshes after 60 s, keeps it on a failed refresh and ignores a read from before a clear (AC-6)", async () => {
  const t = rig();
  clock();
  const maintainers = async () => (await listWorkflow(t.repo)).workflow.maintainers;
  assert.deepEqual(await maintainers(), ["boss"], "the first read waits");
  t.put("contents", CONFIG("cleo"));
  assert.deepEqual(await maintainers(), ["boss"], "inside 60 s the cache answers");
  later(61_000);
  t.hold();
  assert.deepEqual(await within(maintainers()), ["boss"], "expired: the last value at once");
  t.release();
  await until("the refresh", () => t.done(2));
  await pause(50);
  assert.deepEqual(await maintainers(), ["cleo"], "then the new one");
  // A failed refresh keeps the last value.
  later(61_000);
  t.put("fail", "boom");
  assert.deepEqual(await maintainers(), ["cleo"]);
  await until("the failed refresh", () => t.done(3));
  fs.rmSync(path.join(t.dir, "fail"));
  // The failed refresh settles a moment after its gh call ends; each read meanwhile shares it, and the first after it starts the retry.
  await until("the failed refresh to settle and the retry to start", () => {
    void maintainers();
    return t.calls().length >= 4;
  });
  assert.deepEqual(await maintainers(), ["cleo"], "the failure left no entry, so the next call read again");
  await until("the retry", () => t.done(4));
  await pause(50);
  // A read from before a clear does not replace a newer value, even if it ends last.
  later(61_000);
  t.put("contents", CONFIG("old"));
  const start = t.calls().length;
  t.hold(`hold.${start + 1}`);
  void listWorkflow(t.repo);
  await until("the old read", () => t.calls().length === start + 1);
  clearWorkflowCache();
  t.put("contents", CONFIG("new"));
  assert.deepEqual((await repoWorkflow(t.repo)).workflow.maintainers, ["new"], "repoWorkflow reads after a clear");
  t.release(`hold.${start + 1}`);
  await until("the old read to end", () => t.done(start + 1));
  await pause(50);
  assert.deepEqual(await maintainers(), ["new"]);
});

test("plugin start begins the reads without waiting, and a failed read does not throw (AC-8)", async () => {
  const t = rig();
  t.hold();
  warmListReads();
  await until("both reads", () => t.calls(/^api user/).length === 1 && t.calls(/contents/).length === 1);
  t.release();
  t.put("fail", "boom");
  t.values.ghPath = path.join(t.dir, "missing-gh");
  t.values.repos = [];
  warmListReads(); // no repository and no gh: nothing is thrown, nothing is left unhandled
  await pause(200);
});

test("the Tasks list puts the engine's dispatch order first in Ready and Backlog, and keeps other states in place", async () => {
  const t = rig({ snapshot: true });
  const state = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"));
  const at = new Date().toISOString();
  const issue = (number: number, label: string) => ({ number, title: `Issue ${number}`, body: "", labels: [{ name: label }], updated_at: at, items: [], complete: true });
  fs.writeFileSync(path.join(state, "snapshot.json"), JSON.stringify({
    v: 1, repo: t.repo, at, prs: [],
    issues: [issue(1, "Ready"), issue(2, "Working"), issue(3, "Ready"), issue(4, "Backlog"), issue(5, "Ready"), issue(6, "Backlog")],
  }));
  fs.writeFileSync(path.join(state, "dispatch-order.json"), JSON.stringify({ v: 1, at, ready: [5], backlog: [6] }));
  assert.deepEqual((await listIssues()).items.map((i) => i.number), [5, 2, 1, 6, 3, 4]);
  // A stale record is not used: queue order alone.
  fs.writeFileSync(path.join(state, "dispatch-order.json"), JSON.stringify({ v: 1, at: new Date(Date.now() - 3_600_000).toISOString(), ready: [5], backlog: [6] }));
  clearWorkflowCache();
  assert.deepEqual((await listIssues()).items.map((i) => i.number), [1, 2, 3, 4, 5, 6]);
});

test("the PR preview returns the snapshot time and number, title and GitHub URL only, with no login or config read (AC-1)", async () => {
  const t = rig({ snapshot: true });
  t.hold("hold"); // a held gh would block any login or config read
  const { repo, preview } = await within(prPreview(t.repo));
  t.release();
  assert.equal(repo, t.repo);
  assert.deepEqual(preview?.prs, [{ number: 7, title: "A PR", url: `https://github.com/${t.repo}/pull/7` }]);
  assert.deepEqual(Object.keys(preview!).sort(), ["at", "prs"]);
  assert.equal(t.calls().length, 0);
});

test("the PR preview is null for a missing, stale or other-repository snapshot, and refuses an unconfigured repository (AC-1)", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...good, at: new Date(Date.now() - 3_600_000).toISOString() }));
  assert.equal((await prPreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, repo: "acme/other" }));
  assert.equal((await prPreview(t.repo)).preview, null);
  fs.rmSync(file);
  assert.equal((await prPreview(t.repo)).preview, null);
  await assert.rejects(prPreview("acme/not-configured"), /not one of the configured repositories/);
});

test("a fresh PR list (Retry) reads the config again, a plain one does not (AC-3)", async () => {
  const t = rig({ snapshot: true });
  await listPrs();
  const cold = t.calls(/contents/).length;
  await listPrs();
  assert.equal(t.calls(/contents/).length, cold);
  await listPrs(true);
  assert.ok(t.calls(/contents/).length > cold);
});

test("a Retry whose config read fails keeps reporting the failure until a read succeeds (no old config in between)", async () => {
  const t = rig({ snapshot: true });
  await listPrs();
  t.put("fail", "HTTP 502");
  await assert.rejects(listPrs(true), /502/);
  await assert.rejects(listPrs(), /502/);
  fs.rmSync(path.join(t.dir, "fail"));
  assert.equal((await listPrs()).items.length, 1);
});

test("the PR preview is null, not an error, when a snapshot entry lacks a number or a title", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...good, prs: [null, ...good.prs] }));
  assert.equal((await prPreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, prs: [{ ...good.prs[0], title: undefined }] }));
  assert.equal((await prPreview(t.repo)).preview, null);
});

test("a list answer reports the repositories it covers", async () => {
  const t = rig({ snapshot: true });
  assert.deepEqual((await listPrs()).repos, [t.repo]);
});

// A second configured repository on the rig: it has no snapshot, so any read of it shows as a gh call that names it.
function twoRepos(t: ReturnType<typeof rig>) {
  const other = `${t.repo}-other`;
  useStore({ read: async () => ({ status: "valid", values: { ...t.values, repos: [t.repo, other] } }) } as never);
  return other;
}

test("with repo, the issue and PR lists read only that configured repository, matched case-insensitively (AC-1)", async () => {
  const t = rig({ snapshot: true });
  const other = twoRepos(t);
  const issues = await listIssues(t.repo.toUpperCase());
  assert.deepEqual(issues.items.map((i) => [i.repo, i.number]), [[t.repo, 5]]);
  const prs = await listPrs(false, t.repo.toUpperCase());
  assert.deepEqual(prs.repos, [t.repo]);
  assert.deepEqual(prs.items.map((p) => [p.repo, p.number]), [[t.repo, 7]]);
  assert.equal(t.calls(new RegExp(other)).length, 0, "no call names the other repository");
  // Without repo, both are read.
  await listIssues();
  assert.ok(t.calls(new RegExp(other)).length > 0, "the unscoped list reads the other repository");
});

test("an unconfigured repo gets an empty answer and no GitHub, snapshot or config read (AC-1)", async () => {
  const t = rig({ snapshot: true });
  await listPrs(); // warm the login so only list reads are left to count
  const before = t.calls().length;
  const issues = await listIssues("evil/repo");
  assert.deepEqual(issues.items, []);
  const prs = await listPrs(false, "evil/repo");
  assert.deepEqual([prs.items, prs.repos], [[], []]);
  assert.equal(t.calls().length, before);
});

// Incomplete issues in the snapshot (the engine could not hold all their comments), blocked: each needs its comments read.
function incompleteBlocked(t: ReturnType<typeof rig>, numbers: number[]) {
  const state = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"));
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(state, "snapshot.json"), JSON.stringify({
    v: 1, repo: t.repo, at, prs: [],
    issues: numbers.map((number) => ({ number, title: `Issue ${number}`, body: "", labels: [{ name: "Blocked" }], updated_at: at, items: [], complete: false })),
  }));
}
const node = (text: string) => ({ body: `body ${text}`, comments: { nodes: [{ body: `<!-- apm:blocked -->\nneeded ${text}`, author: { login: "bot" }, createdAt: "2026-01-01T00:00:00Z", url: "https://example.test/c" }] } });

test("several incomplete blocked issues are read with one batched GraphQL request and no per-item view (AC-5)", async () => {
  const t = rig({ snapshot: true });
  incompleteBlocked(t, [11, 12, 13]);
  t.put("graphql", JSON.stringify({ data: { repository: { i11: node("11"), i12: node("12"), i13: node("13") } } }));
  const { items } = await listIssues();
  assert.equal(t.calls(/^api graphql/).length, 1);
  assert.equal(t.calls(/^issue view/).length, 0);
  assert.deepEqual(items.map((i) => i.context), ["body 11", "body 12", "body 13"]);
  assert.ok(items.every((i) => i.blocker?.body.includes("needed")));
});

test("a failed batch, or a number it lacks, falls back to the per-item view with the same result as before (AC-6)", async () => {
  const t = rig({ snapshot: true });
  incompleteBlocked(t, [11, 12]);
  // No graphql answer: the request fails and every item reads its own view.
  const { items } = await listIssues();
  assert.equal(t.calls(/^api graphql/).length, 1);
  assert.equal(t.calls(/^issue view/).length, 2);
  assert.deepEqual(items.map((i) => i.context), ["per-item body", "per-item body"]);
  // The batch has a node for 11 only: 12 uses its view.
  clearWorkflowCache();
  t.put("calls", "");
  t.put("graphql", JSON.stringify({ data: { repository: { i11: node("11"), i12: null } } }));
  const again = (await listIssues()).items;
  assert.equal(t.calls(/^api graphql/).length, 1);
  assert.equal(t.calls(/^issue view 12/).length, 1);
  assert.equal(t.calls(/^issue view 11/).length, 0);
  assert.deepEqual(again.map((i) => i.context), ["body 11", "per-item body"]);
});

test("incomplete design drafts in the PR list are read with one batched GraphQL request and no per-item view (AC-5)", async () => {
  const t = rig({ snapshot: true });
  const state = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"));
  const at = new Date().toISOString();
  const pr = (number: number) => ({
    number, title: `PR ${number}`, isDraft: true, headRefName: `agent/issue-${number}`, headRefOid: "abc", baseRefName: "main", author: { login: "boss" },
    labels: [{ name: "PendingDesign" }], updated_at: at, comments: [], reviewItems: [], complete: false,
  });
  fs.writeFileSync(path.join(state, "snapshot.json"), JSON.stringify({ v: 1, repo: t.repo, at, issues: [], prs: [pr(21), pr(22)] }));
  const prNode = (marker: string) => ({ body: "", comments: { nodes: [{ body: marker, author: { login: "bot" }, createdAt: "2026-01-02T00:00:00Z", url: "" }] }, commits: { nodes: [] } });
  t.put("graphql", JSON.stringify({ data: { repository: { i21: prNode("<!-- apm:design-review -->"), i22: prNode("<!-- apm:design-review -->") } } }));
  const { items } = await listPrs();
  assert.equal(items.length, 2);
  assert.equal(t.calls(/^api graphql/).length, 1);
  assert.equal(t.calls(/^pr view/).length, 0);
});

test("the issue preview returns the snapshot cards with no gh call, using the default workflow before a config was read (AC-1)", async () => {
  const t = rig({ snapshot: true });
  t.hold("hold"); // a held gh would block any login or config read
  const { repo, preview } = await within(issuePreview(t.repo));
  t.release();
  assert.equal(repo, t.repo);
  assert.deepEqual(preview?.issues.map((i) => [i.number, i.title, i.state, i.url, i.blocker]), [[5, "An issue", "Working", `https://github.com/${t.repo}/issues/5`, null]]);
  assert.deepEqual(preview?.repoStates[t.repo], preview?.states);
  assert.equal(t.calls().length, 0);
});

test("the Tasks list and the preview set planned from the snapshot's plan comments with no gh call, and not once dispatched (#1770)", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const at = new Date().toISOString();
  const before = new Date(Date.now() - 60_000).toISOString();
  const plan = { v: 1, size: "M", ac: ["AC-1 works"], nonGoals: [], paths: ["a.ts"], review: { reviewers: [], why: "small" } };
  const planned = { body: `<!-- apm:report -->\n<!-- apm:plan -->\n\`\`\`apm-plan\n${JSON.stringify(plan)}\n\`\`\``, at: before, login: "boss", bot: false };
  const issue = (number: number, label: string, items: object[], over: object = {}) => ({ number, title: `Issue ${number}`, body: "", labels: [{ name: label }], updated_at: at, items, complete: true, ...over });
  fs.writeFileSync(file, JSON.stringify({
    v: 1, repo: t.repo, at, prs: [],
    issues: [
      issue(1, "Ready", [planned]), issue(2, "Ready", []), issue(3, "Working", [planned]), issue(4, "Backlog", [planned, { body: "more", at, login: "boss", bot: false }]),
      issue(5, "Ready", [{ ...planned, login: "stranger" }]), issue(6, "Ready", [planned], { complete: false }),
    ],
  }));
  t.put("contents", `${CONFIG("boss")}labels: []\n`);
  const list = await listIssues();
  const flags = (items: { number: number; planned: boolean }[]) => items.map((i): [number, boolean] => [i.number, i.planned]).sort((a, b) => a[0] - b[0]);
  const want = [[1, true], [2, false], [3, false], [4, false], [5, false], [6, false]];
  assert.deepEqual(flags(list.items), want);
  const calls = t.calls().length;
  const { preview } = await issuePreview(t.repo);
  assert.deepEqual(flags(preview!.issues), want);
  assert.equal(t.calls().length, calls);
  assert.equal(t.calls(/issue list/).length, 0);
});

test("the preview and the full list read the same epic and breakdown from the snapshot bodies, with no gh call (#2205 AC-3)", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const at = new Date().toISOString();
  const split = "- [x] #61 First <!-- apm:child A -->\n- [ ] #62 Second <!-- apm:child B -->";
  const epic = "- [ ] #60 Split parent <!-- apm:child A -->\n- [ ] #63 Backlog item <!-- apm:child B -->\n- [x] #64 Gone <!-- apm:child C -->";
  const issue = (number: number, body: string, ...labels: string[]) => ({ number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })), updated_at: at, items: [], complete: true });
  fs.writeFileSync(file, JSON.stringify({
    v: 1, repo: t.repo, at, prs: [],
    issues: [issue(59, epic, "Epic", "Backlog"), issue(60, split, "Blocked"), issue(63, "", "Backlog"), issue(65, "plain", "Ready"), issue(66, "", "Epic", "Epic:Parked", "Backlog")],
  }));
  t.put("contents", `${CONFIG("boss")}labels: []\n`);
  const list = await listIssues();
  const { preview } = await issuePreview(t.repo);
  const tracker = (items: { number: number; epic: unknown; breakdown: unknown }[]) => items.map((i) => [i.number, i.epic, i.breakdown]);
  assert.deepEqual(tracker(preview!.issues), tracker(list.items));
  const byNum = (n: number) => preview!.issues.find((i) => i.number === n)!;
  assert.deepEqual(byNum(60).breakdown, { done: 1, total: 2 });
  // The Epic:Parked label sets parked, on the preview and the full list alike; an epic without it is released.
  assert.equal(byNum(66).epic?.parked, true);
  assert.equal(list.items.find((i) => i.number === 66)?.epic?.parked, true);
  assert.deepEqual(byNum(59).epic, { parked: false, done: 1, total: 3, items: [
    { number: 60, title: "Issue 60", state: "Blocked", breakdown: { done: 1, total: 2 } },
    { number: 63, title: "Issue 63", state: "Backlog", breakdown: null },
    { number: 64, title: "Gone", state: "closed", breakdown: null },
  ] });
  assert.equal(byNum(65).epic, null);
  assert.equal(byNum(65).breakdown, null);
  assert.equal(t.calls(/^issue /).length, 0);
});

test("a blocked epic item whose snapshot body is incomplete gets its breakdown from the full read, also on the epic row (#2205)", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const at = new Date().toISOString();
  const epic = "- [ ] #60 Split parent <!-- apm:child A -->";
  const issue = (number: number, body: string, complete: boolean, ...labels: string[]) => ({ number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })), updated_at: at, items: [], complete });
  fs.writeFileSync(file, JSON.stringify({ v: 1, repo: t.repo, at, prs: [], issues: [issue(59, epic, true, "Epic", "Backlog"), issue(60, "", false, "Blocked")] }));
  t.put("contents", `${CONFIG("boss")}labels: []\n`);
  t.put("graphql", JSON.stringify({ data: { repository: { i60: { ...node("60"), body: "- [x] #61 First <!-- apm:child A -->\n- [ ] #62 Second <!-- apm:child B -->" } } } }));
  const { items } = await listIssues();
  const want = { done: 1, total: 2 };
  assert.deepEqual(items.find((i) => i.number === 60)?.breakdown, want);
  assert.deepEqual(items.find((i) => i.number === 59)?.epic?.items[0].breakdown, want);
});

test("the issue preview uses the last good workflow of the repository when one was read (AC-1)", async () => {
  const t = rig({ snapshot: true });
  t.put("contents", `${CONFIG("boss")}labels: []\n`);
  await listIssues();
  const calls = t.calls().length;
  const { preview } = await issuePreview(t.repo);
  assert.equal(preview?.issues.length, 1);
  assert.equal(t.calls().length, calls);
});

test("the issue preview is null for a missing, stale, other-repository or malformed snapshot, and refuses an unconfigured repository (AC-1)", async () => {
  const t = rig({ snapshot: true });
  const file = path.join(t.dir, "state", "apm", t.repo.replace("/", "-"), "snapshot.json");
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...good, at: new Date(Date.now() - 3_600_000).toISOString() }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, repo: "acme/other" }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, issues: [null, ...good.issues] }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, issues: [{ ...good.issues[0], title: undefined }] }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, issues: [{ ...good.issues[0], updated_at: undefined }] }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, issues: [{ ...good.issues[0], labels: [null] }] }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.writeFileSync(file, JSON.stringify({ ...good, issues: [{ ...good.issues[0], labels: ["Working"] }] }));
  assert.equal((await issuePreview(t.repo)).preview, null);
  fs.rmSync(file);
  assert.equal((await issuePreview(t.repo)).preview, null);
  await assert.rejects(issuePreview("acme/not-configured"), /not one of the configured repositories/);
});

test("a fresh issue list (Retry) reads the config again, a plain one does not, and a failed Retry forgets the old config (AC-3)", async () => {
  const t = rig({ snapshot: true });
  await listIssues();
  const cold = t.calls(/contents/).length;
  await listIssues();
  assert.equal(t.calls(/contents/).length, cold);
  assert.deepEqual((await listIssues(undefined, true)).repos, [t.repo]);
  assert.ok(t.calls(/contents/).length > cold);
  t.put("fail", "HTTP 502");
  await assert.rejects(listIssues(undefined, true), /502/);
  await assert.rejects(listIssues(), /502/);
  fs.rmSync(path.join(t.dir, "fail"));
  assert.equal((await listIssues()).items.length, 1);
});

test("readWorkflows: a warm read makes no gh call, a read after 60 s and a fresh read ask GitHub again (AC-4)", async () => {
  const t = rig();
  clock();
  await readWorkflows([t.repo]);
  const cold = t.calls(/contents/).length;
  assert.ok(cold > 0);
  await readWorkflows([t.repo]);
  later(30_000);
  await readWorkflows([t.repo]);
  assert.equal(t.calls(/contents/).length, cold);
  later(31_000);
  await readWorkflows([t.repo]);
  const stale = t.calls(/contents/).length;
  assert.ok(stale > cold);
  await readWorkflows([t.repo], true);
  assert.ok(t.calls(/contents/).length > stale);
});

test("forgetWorkflow drops the last good config and the cache entry; a read still running does not put it back (#1665)", async () => {
  const t = rig();
  await repoWorkflow(t.repo);
  assert.ok(peekWorkflow(t.repo), "the read left a last good config");
  forgetWorkflow(t.repo);
  assert.equal(peekWorkflow(t.repo), undefined);
  const before = t.calls().length;
  await repoWorkflow(t.repo);
  assert.equal(t.calls().length, before + 1, "the cache entry went too: the next read asks GitHub");
  forgetWorkflow(t.repo);
  // A read that is still running when the repository is forgotten.
  const start = t.calls().length;
  t.hold(`hold.${start + 1}`);
  const running = repoWorkflow(t.repo);
  await until("the running read", () => t.calls().length === start + 1);
  forgetWorkflow(t.repo);
  t.release(`hold.${start + 1}`);
  await running;
  await pause(50);
  assert.equal(peekWorkflow(t.repo), undefined, "the settled read left no last good config");
});

test("forgetFormats drops the cached formats of one repository (#1665)", async () => {
  const t = rig();
  t.put("fail", "Not Found");
  await repoFormats(t.repo);
  const first = t.calls().length;
  await repoFormats(t.repo);
  assert.equal(t.calls().length, first, "cached");
  forgetFormats(t.repo);
  await repoFormats(t.repo);
  assert.equal(t.calls().length, first + 1, "read again after the forget");
});

// A live read with an epic (number 50, open items 51 and 52) and a plain blocked issue (53). The batch holds the epic and
// the blocked issue, never the epic's items.
function epicRig() {
  const t = rig();
  const at = "2026-01-01T00:00:00Z";
  const issue = (number: number, ...labels: string[]) => ({ number, title: `Issue ${number}`, url: `https://example.test/${number}`, labels: labels.map((name) => ({ name })), updatedAt: at });
  t.put("issues", JSON.stringify([issue(50, "Epic", "Blocked"), issue(51, "Ready"), issue(52, "Ready"), issue(53, "Blocked")]));
  const epicBody = "- [ ] #51 One <!-- apm:child a -->\n- [ ] #52 Two <!-- apm:child b -->";
  t.put("graphql", JSON.stringify({ data: { repository: { i50: { ...node("50"), body: epicBody }, i53: node("53") } } }));
  return t;
}

test("the notifier read makes no view call for the open items of an epic and still leaves the epic out of blocked (#2023 AC-1, AC-2)", async () => {
  const t = epicRig();
  const snap = await noticeSnapshot(t.repo);
  assert.equal(t.calls(/^issue view/).length, 0);
  assert.deepEqual(snap.blocked.map((b) => b.number), [53]);
});

test("the live list marks an epic with the Epic:Parked label as parked and one without as released (#2206 AC-1)", async () => {
  const t = epicRig();
  const at = "2026-01-01T00:00:00Z";
  const issue = (number: number, ...labels: string[]) => ({ number, title: `Issue ${number}`, url: `https://example.test/${number}`, labels: labels.map((name) => ({ name })), updatedAt: at });
  t.put("issues", JSON.stringify([issue(50, "Epic", "Epic:Parked", "Backlog"), issue(54, "Epic", "Backlog"), issue(51, "Ready"), issue(52, "Ready")]));
  t.put("graphql", JSON.stringify({ data: { repository: { i50: { ...node("50"), body: "" }, i54: { ...node("54"), body: "" } } } }));
  const { items } = await listIssues();
  assert.deepEqual(items.filter((i) => i.epic).map((i) => [i.number, i.epic?.parked]), [[50, true], [54, false]]);
});

test("the board list still reads the body of each open epic item (#2023 AC-3)", async () => {
  const t = epicRig();
  const { items } = await listIssues();
  assert.deepEqual(t.calls(/^issue view/).map((c) => c.split(" ")[2]).sort(), ["51", "52"]);
  assert.equal(items.find((i) => i.number === 50)?.epic?.total, 2);
});
