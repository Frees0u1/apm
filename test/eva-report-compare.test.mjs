import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { privateContent } from "../server/github-privacy.mjs";
import { renderSummary } from "../scripts/eva/report.mjs";
import { addPrevious, gen, makeRepo, makeState, read, result, store, useEvaTmp } from "./eva-report-helper.mjs";

useEvaTmp();

const rowOf = (rows, measure) => rows.find((r) => r.measure === measure);

test("AC-1, AC-2: report.json holds both windows and the comparison, and summary.md shows each count in step", async () => {
  const stateDir = addPrevious(makeState());
  assert.equal((await gen({ stateDir })).complete, true);
  const report = JSON.parse(read("report.json"));
  assert.deepEqual(report.windows, {
    current: { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" },
    previous: { since: "2026-12-08T00:00:00.000Z", until: "2026-12-10T00:00:00.000Z" },
  });
  assert.deepEqual(report.previous.coverage.collectors.map((c) => c.id), ["ci-recovery", "quality", "intervention", "permissions", "failures"]);
  assert.equal(report.previous.coverage.complete, true);
  const c = report.comparison;
  const cohort = rowOf(c.quality.rows, "cohort");
  assert.equal(cohort.current.numerator, result(report, "quality").cohort);
  assert.ok(Number.isInteger(cohort.previous.numerator));
  assert.equal(cohort.change, cohort.current.value - cohort.previous.value);
  const admitted = rowOf(c.intervention, "admittedIssues");
  assert.equal(admitted.current.value, 1);
  assert.equal(admitted.previous.value, 2);
  assert.equal(admitted.change, -1);
  assert.ok(c.coverage.previous.quality.exclusions);
  const summary = read("summary.md");
  assert.equal(summary, renderSummary(report));
  assert.match(summary, /\| admittedIssues \| 2 \| 1 \| -1 \|/);
  assert.match(summary, new RegExp(`\\| cohort \\| ${cohort.previous.value} \\| ${cohort.current.value} \\|`));
  for (const t of ["### Quality", "### Intervention", "### CI recovery", "### Failure ranking", "#### Quality by origin: unknown"]) assert.ok(summary.includes(t), t);
  assert.ok(c.quality.groups.origin.unknown);
});

// Raw broker permission lines whose `subject` holds command text, an absolute path, a ~ path and a URL with a token. The
// snapshot projection drops them; the report must not show them.
const SEEDS = {
  command: "git push --force origin main && rm -rf build-SEED-CMD",
  abs: "/Users/someone/private/SEED-ABS.txt",
  home: "cat ~/private/SEED-HOME-key",
  url: "curl https://example.com/x?token=ghp_SEEDTOKENabcdefghijklmnopqrstuvwxyz0123",
};
function addPermissions(dir) {
  const perm = (at, run, role, provider, issue, request, decision, rule, tier, subject, extra = {}) => ({ at, kind: "permission", run, role, provider, issue, request, decision, rule, tier, subject, ...extra });
  const current = [
    perm("2026-12-10T07:10:00Z", "r1", "implementer", "claude", 5, "a1", "approve", "policy:implementer/read", 1, SEEDS.command),
    perm("2026-12-10T07:20:00Z", "r1", "implementer", "claude", 5, "p1", "pending", "needs:network", 3, SEEDS.abs),
    { at: "2026-12-10T07:21:00Z", kind: "permission.answer", run: "r1", issue: 5, request: "p1", answer: "always", by: "someone", subject: SEEDS.home, waitMs: 60000, resolution: "maintainer:always", grant: "g-1" },
    perm("2026-12-10T08:10:00Z", "r2", "reviewer", "codex", 5, "p2", "pending", "needs:network", 3, SEEDS.url),
    { at: "2026-12-10T08:10:30Z", kind: "permission.resolved", run: "r2", request: "p2", subject: SEEDS.url, waitMs: 30000, resolution: "paseo" },
    perm("2026-12-10T08:20:00Z", "r2", "reviewer", "codex", 5, "d1", "deny", "policy:reviewer/no-write", 2, "unrecognized command (write)"),
    perm("2026-12-10T08:21:00Z", "r2", "reviewer", "codex", 5, "d2", "deny", "rule:read-outside", 0, SEEDS.home),
  ];
  const previous = [
    perm("2026-12-09T07:10:00Z", "p1", "implementer", "claude", 5, "a1", "approve", "policy:implementer/read", 1, SEEDS.command),
    perm("2026-12-09T09:10:00Z", "p3", "verifier", "claude", 6, "d1", "deny", "policy:verifier/no-write", 2, SEEDS.abs),
  ];
  const append = (day, lines) => fs.appendFileSync(path.join(dir, "events", `${day}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  append("2026-12-10", current);
  append("2026-12-09", previous);
  return dir;
}

test("AC-1, AC-2, AC-3: the permission section and comparison come from report.json and hold no command text", async () => {
  const stateDir = addPermissions(addPrevious(makeState()));
  assert.equal((await gen({ stateDir })).complete, true);
  const report = JSON.parse(read("report.json"));
  const summary = read("summary.md");
  assert.equal(summary, renderSummary(report));
  const pm = result(report, "permissions");
  assert.deepEqual(pm.dimensions, ["provider", "role", "providerRole"]);
  assert.equal(pm.measures.volume.decisions, 5);
  assert.deepEqual(Object.keys(pm.measures.volume.by.provider), ["claude", "codex"]);

  // AC-1: the section shows the blind spot, the denominator and the same figures as the JSON.
  assert.ok(summary.includes("## Permissions\n"));
  assert.ok(summary.includes(`- blind spot: ${pm.blindSpot}`));
  assert.match(summary, /- denominator: broker decisions per run admitted in the window/);
  assert.ok(summary.includes(`- events: ${pm.counts.events}`));
  const v = pm.measures.volume;
  assert.ok(summary.includes(`| all | ${v.decisions} | ${v.numerator} | ${v.denominator} |`));
  for (const dim of pm.dimensions) for (const [value, n] of Object.entries(v.by[dim])) assert.ok(summary.includes(`| ${dim}: ${value} | ${n.decisions} | ${n.numerator} |`), `${dim}: ${value}`);
  assert.ok(summary.includes("- `unrecognized command (write)`: 1"));
  assert.ok(summary.includes("- `needs:network`: 2"));

  // AC-2: comparison rows against the previous window, overall and per provider, role and provider x role.
  const c = report.comparison.permissions;
  const decisions = rowOf(c.rows, "volume.decisions");
  assert.deepEqual([decisions.previous.value, decisions.current.value, decisions.change], [2, 5, 3]);
  assert.deepEqual(Object.keys(c.groups), ["provider", "role", "providerRole"]);
  assert.deepEqual(Object.keys(c.groups.role), ["implementer", "reviewer", "verifier"]);
  assert.equal(rowOf(c.groups.provider.codex, "volume.decisions").previous.value, 0);
  assert.equal(rowOf(c.groups.provider.codex, "outcome:deny").change, null);
  assert.ok(report.comparison.coverage.previous.permissions.counts);
  for (const t of ["### Permissions", "#### Permissions by provider: codex", "#### Permissions by role: verifier", "#### Permissions by providerRole: claude/implementer"]) assert.ok(summary.includes(t), t);
  assert.match(summary, /\| volume\.decisions \| 2 \| 5 \| \+3 \|/);

  // AC-3: no seeded subject text, path, token or host reaches either file.
  for (const [name, text] of [["report.json", read("report.json")], ["summary.md", summary]]) {
    for (const seed of [...Object.values(SEEDS), "SEED-CMD", "SEED-ABS", "SEED-HOME", "SEEDTOKEN", "example.com", "someone"]) assert.equal(text.includes(seed), false, `${name}: ${seed}`);
    assert.deepEqual(privateContent(text), [], name);
  }
});

test("AC-3: an empty previous window gives unknown for every rate, never 0", async () => {
  assert.equal((await gen()).complete, true);
  const report = JSON.parse(read("report.json"));
  const rates = report.comparison.quality.rows.filter((r) => r.measure !== "cohort");
  assert.ok(rates.length > 0);
  for (const r of rates) assert.equal(r.change, null, r.measure);
  assert.equal(rowOf(report.comparison.intervention, "personRequired").change, null);
  assert.equal(rowOf(report.comparison.ciRecovery, "repairs").change, null);
  assert.match(read("summary.md"), /\| firstPass \| 0\/0 \(unknown\) \| .* \| unknown \|/);
  // A statistic over chains shows how many chains it has.
  assert.match(read("summary.md"), /\| elapsedMs\.median \| unknown \(n=0\) \| \d+ \(n=1\) \| unknown \|/);
});

test("AC-5: two runs of the same window give the same report.json", async () => {
  const stateDir = addPrevious(makeState());
  const repo = makeRepo();
  await gen({ repo, stateDir });
  const first = read("report.json");
  await gen({ repo, stateDir, storeDir: store("store2") });
  assert.equal(read("report.json", store("store2")), first);
});

