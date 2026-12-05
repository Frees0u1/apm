import assert from "node:assert/strict";
import test from "node:test";
import { healLedger, issueOfPr, parseLedgerLine, refFor, reportedSince } from "../workflow/lib/ledger.mjs";
import { endedAgents } from "../workflow/lib/report.mjs";
import { parseConfig, KIT_ROOT } from "../workflow/lib/config.mjs";
import fs from "node:fs";
import path from "node:path";

const config = { ...parseConfig(fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]")).config, root: "/r" };
const NOW = Date.parse("2026-12-05T08:00:00Z");
const dead = () => false;
const base = { alive: dead, closed: () => false, issueOfPr: () => null, now: NOW };

test("ledger: a line parses to its parts", () => {
  assert.deepEqual(parseLedgerLine("PR #85 verifier running -> report · since 2026-12-05T06:30:43.380Z · id:v85 · provider:claude · pid:7"), {
    ref: "PR #85", number: 85, pr: true, role: "verifier", status: "running", next: "report", since: "2026-12-05T06:30:43.380Z", id: "v85", provider: "claude", run: null, pid: 7,
  });
  assert.equal(parseLedgerLine("not a line"), null);
});

test("ledger: an agent PR is keyed by its issue (the verifier's line and its recorded report meet), a stand-alone PR by itself", () => {
  const gh = (head) => ({ json: () => ({ headRefName: head }) });
  assert.equal(issueOfPr(config, gh(`${config.branchPrefix}72`), 86), 72);
  assert.equal(issueOfPr(config, gh("feature/x"), 86), null);
  assert.equal(refFor(config, gh(`${config.branchPrefix}72`), { pr: 86 }), "#72");
  assert.equal(refFor(config, gh("feature/x"), { pr: 90 }), "PR #90");
  assert.equal(refFor(config, gh("x"), { issue: 5 }), "#5");
});

test("ledger heal: PR #86's orphaned verifier line (RCA, 2026-12-05) is dropped, its report being on the issue", () => {
  const text = [
    "PR #86 verifier running -> report · since 2026-12-05T06:30:43.513Z · id:verifier-86b · provider:claude",
    "#72 verifier pass -> maintainer · since 2026-12-05T06:31:49.006Z · id:verifier-86b · provider:claude",
  ].join("\n");
  const r = healLedger(text, { ...base, issueOfPr: (n) => (n === 86 ? 72 : null) });
  assert.equal(r.text, "#72 verifier pass -> maintainer · since 2026-12-05T06:31:49.006Z · id:verifier-86b · provider:claude\n");
  assert.deepEqual(r.notes, ["PR #86 verifier: dropped, its report is on #72 (pass)"]);
});

test("ledger heal: a newer PR-keyed line moves to the issue's key and replaces the older result", () => {
  const text = [
    "#72 verifier fail -> implementer · since 2026-12-05T06:00:00Z · id:a",
    "PR #86 verifier running -> report · since 2026-12-05T07:00:00Z · id:b",
  ].join("\n");
  const r = healLedger(text, { ...base, alive: () => true, issueOfPr: () => 72 });
  assert.equal(r.text, "#72 verifier running -> report · since 2026-12-05T07:00:00Z · id:b\n");
});

test("ledger heal: a stand-alone PR's line stays", () => {
  const text = "PR #90 lander running -> report · since 2026-12-05T07:30:00Z · id:c · pid:9\n";
  assert.equal(healLedger(text, { ...base, alive: () => true }).text, text);
});

test("ledger heal: running lines close when the issue or PR is closed, or past the longest a run may take; a live pid or a posted report keeps them", () => {
  const text = [
    "#1 implementer running -> report · since 2026-12-05T07:55:00Z · id:a",
    "#2 verifier running -> report · since 2026-12-05T07:55:00Z · id:b",
    "#3 implementer running -> report · since 2026-12-05T01:00:00Z · id:c · provider:claude",
    "#4 implementer running -> report · since 2026-12-05T01:00:00Z · id:d · pid:44",
    "#5 lander running -> report · since 2026-12-05T07:00:00Z · id:e",
  ].join("\n");
  const r = healLedger(text, { ...base, alive: (pid) => pid === 44, closed: (ref) => ref === "#1", reported: (a) => a.number === 5, ttlMs: 4 * 3600_000 });
  const lines = r.text.trim().split("\n");
  assert.match(lines[0], /^#1 implementer closed -> none · since 2026-12-05T08:00:00.000Z · id:a$/);
  assert.equal(lines[1], "#2 verifier running -> report · since 2026-12-05T07:55:00Z · id:b");
  assert.match(lines[2], /^#3 implementer lost -> retry · since \S+ · id:c · provider:claude$/);
  assert.match(lines[3], /pid:44$/);
  assert.match(lines[4], /^#5 lander running/);
  assert.equal(r.notes.length, 2);
});

test("ledger: a running line is due once a trusted report of its role is newer than it, with or without a pid", () => {
  const text = [
    "#72 lander running -> report · since 2026-12-05T06:32:07.940Z · id:12449e33 · provider:claude · pid:29025",
    "#71 verifier running -> report · since 2026-12-05T06:30:00Z · id:v",
    "#70 verifier running -> report · since 2026-12-05T06:30:00Z · id:w",
  ].join("\n");
  const block = (role) => "```apm-report\n" + JSON.stringify({ v: 1, role, issue: role === "lander" ? 72 : null, pr: role === "lander" ? null : 85, status: role === "lander" ? "done" : "pass", next: role === "lander" ? "none" : "maintainer", needs: null, summary: "ok", ...(role === "verifier" ? { head: "a".repeat(40) } : {}) }) + "\n```";
  const items = {
    72: [{ body: `<!-- apm:report -->\n${block("lander")}`, at: "2026-12-05T06:34:08Z", login: "alice", bot: false }],
    71: [{ body: `<!-- apm:report -->\n${block("verifier")}`, at: "2026-12-05T06:32:02Z", login: "alice", bot: false }],
    70: [{ body: `<!-- apm:report -->\n${block("verifier")}`, at: "2026-12-05T06:29:00Z", login: "alice", bot: false }], // older than the line
  };
  const gh = { issueItems: (n) => items[n] || [], json: () => [] };
  const reported = (a) => Boolean(reportedSince(config, gh, a));
  const due = endedAgents(text, () => false, reported).map((a) => `${a.ref} ${a.role}: ${a.why}`);
  assert.deepEqual(due, ["#72 lander: pid 29025 gone", "#71 verifier: report posted"]);
  // A live pid with a posted report is due too: the agent only has its last words left. #70 has none newer than its line.
  assert.deepEqual(endedAgents(text, () => true, reported).map((a) => a.ref), ["#72", "#71"]);
});

import os from "node:os";
import { acquire, releaseLock } from "../workflow/lib/mergelock.mjs";
import { syncLedger } from "../workflow/lib/ledger.mjs";

test("ledger sync: heals agents.md on disk and leaves a line whose report is on GitHub for the overseer to record", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ledgersync-"));
  const file = path.join(dir, "agents.md");
  fs.writeFileSync(file, [
    "PR #86 verifier running -> report · since 2026-12-05T06:30:43.513Z · id:verifier-86b · provider:claude",
    "#72 verifier pass -> maintainer · since 2026-12-05T06:31:49.006Z · id:verifier-86b · provider:claude",
    "#72 lander running -> report · since 2026-12-05T06:32:07.940Z · id:12449e33 · provider:claude · pid:29025",
    "#9 implementer running -> report · since 2026-12-05T06:00:00Z · id:z",
  ].join("\n") + "\n");
  const lander = "```apm-report\n" + JSON.stringify({ v: 1, role: "lander", issue: 72, pr: null, status: "done", next: "none", needs: null, summary: "merged" }) + "\n```";
  const gh = {
    json: (...a) => (a[0] === "pr" && a[1] === "view" ? { headRefName: `${config.branchPrefix}72` } : a[0] === "pr" ? [] : { state: "closed" }),
    issueItems: (n) => (n === 72 ? [{ body: `<!-- apm:report -->\n${lander}`, at: "2026-12-05T06:34:08Z", login: "alice", bot: false }] : []),
  };
  const notes = syncLedger(dir, { ...config, dispatch: { ...config.dispatch, timeoutMinutes: 240 } }, gh, { alive: () => false, now: NOW });
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines.join("\n"), /^#72 verifier pass/m);
  assert.match(lines.join("\n"), /^#72 lander running/m); // its report is on GitHub: the overseer records and routes it
  assert.match(lines.join("\n"), /^#9 implementer closed -> none/m);
  assert.deepEqual(notes.sort(), ["#9 implementer: running -> closed (its issue or PR is closed)", "PR #86 verifier: dropped, its report is on #72 (pass)"]);
  assert.deepEqual(syncLedger(dir, config, gh, { alive: () => false, now: NOW }), []);
});

test("merge lock: the fleet wait judges the ledger the CLI passes (healed, without agents whose report is due)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fleetwait-"));
  fs.writeFileSync(path.join(dir, "agents.md"), "PR #86 verifier running -> report · since T · id:ghost\n");
  const stale = await acquire(dir, { pr: 7, fleet: true, timeoutMs: 20, intervalMs: 5 });
  assert.equal(stale.ok, false);
  releaseLock(dir, 7);
  const healed = await acquire(dir, { pr: 7, fleet: true, timeoutMs: 20, intervalMs: 5, ledger: async () => "" });
  assert.equal(healed.ok, true);
});

test("ledger: a report of an earlier run, or of another run id, never makes a running line due", async () => {
  const { reportedSince } = await import("../workflow/lib/ledger.mjs");
  const cfg = { ...config, maintainers: ["alice"], identity: "human", branchPrefix: "agent/issue-" };
  const body = (run) => `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "implementer", issue: 5, pr: null, status: "failed", next: "retry", needs: null, summary: "x", ...(run ? { run } : {}) })}\n\`\`\`\n`;
  const gh = (items) => ({ issueItems: () => items, json: () => [] });
  const item = (at, run) => ({ body: body(run), login: "alice", bot: false, at });
  const agent = { number: 5, pr: false, role: "implementer", since: "2026-12-05T12:00:00Z", run: "rb" };
  assert.equal(reportedSince(cfg, gh([item("2026-12-05T10:00:00Z")]), agent), null); // stale: before the run started
  assert.equal(reportedSince(cfg, gh([item("2026-12-05T12:30:00Z", "ra")]), agent), null); // an overlapping run's
  assert.ok(reportedSince(cfg, gh([item("2026-12-05T12:30:00Z", "rb")]), agent));
  assert.ok(reportedSince(cfg, gh([item("2026-12-05T12:30:00Z")]), agent)); // legacy: time and role
});
