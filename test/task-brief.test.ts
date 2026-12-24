import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_COLORS, ROLE_ICON, type CardAgent } from "../shared/agents.ts";
import { lineBriefSchema, type LineBrief } from "../shared/agents-line.ts";
import type { RunRow } from "../shared/contracts.ts";
import { handOffText, headlineText, briefActions, briefIssue, briefView, crateBrief, issueBrief, robotBrief, rowBrief, selectedRun, span, type BriefRow } from "../client/task-brief.ts";

const T = Date.parse("2026-12-18T10:00:00.000Z");
const iso = (min: number) => new Date(T + min * 60_000).toISOString();
const NOW = T + 600 * 60_000;

const run = (id: string, role: string, at: number, over: Record<string, unknown> = {}) => ({
  kind: "run", at: iso(at), sinceMs: null, round: 1, issue: 7, run: id, role, station: null, provider: "claude", model: "m", attempt: 1, pr: null,
  queued: iso(at), started: iso(at), ended: null, reported: null, status: null, findings: null, head: null, note: null, quotaWaits: [], permissionWaits: [], ...over,
});
const brief = (entries: unknown[], spans: unknown[] = []): LineBrief => lineBriefSchema.parse({
  issue: 7, entries, durations: { rounds: [], maintainerWait: { totalMs: 0, spans } }, range: { from: "2026-12-10", to: "2026-12-18" }, truncated: false,
});
const nodes = (rows: BriefRow[]) => rows.flatMap((r) => (r.kind === "node" ? [r] : []));

const row = (state: string, over: Partial<RunRow> = {}): RunRow => ({
  run: "r2", role: "implementer", ref: { issue: 7, pr: null }, state, attempt: 1, provider: "claude", model: null, startedBy: null, times: {}, note: null,
  agentId: "agent-1", result: null, delivery: null, routed: null, ...over,
} as RunRow);

const ended = brief([
  run("r1", "planner", 0, { status: "planned" }),
  run("r2", "implementer", 10, { sinceMs: 600_000, status: "awaiting-approval" }),
  run("r3", "reviewer", 30, { sinceMs: 1_200_000, status: "reviewed", findings: 2 }),
  { kind: "handback", at: iso(31), sinceMs: 60_000, round: 2, issue: 7, text: "findings back to implement" },
  run("r4", "implementer", 40, { round: 2, sinceMs: 540_000, quotaWaits: [{ from: iso(40), to: iso(100), pool: "agy", ms: 3_600_000 }] }),
  run("r5", "verifier", 120, { round: 2, status: "fail", permissionWaits: [{ from: iso(121), to: iso(126), request: "q", subject: "gh pr", decision: "allow", answer: null, by: "maintainer", waitMs: 300_000 }] }),
  { kind: "merge", at: iso(200), sinceMs: 1000, round: 2, issue: 7, text: "PR 9 merged" },
], [{ why: "pass", from: iso(130), to: iso(190), ms: 3_600_000 }]);

test("an ended item draws its whole timeline: a node per entry, a round header on each hand-back, fail stamps, waits and gaps", () => {
  const { rows, selected } = briefView(ended, "r2", NOW);
  assert.equal(selected, "r2");
  assert.deepEqual(rows.filter((r) => r.kind === "round"), [{ kind: "round", round: 2 }]);
  assert.equal(rows.findIndex((r) => r.kind === "round"), 3, "the header sits before the first entry of round 2, the hand-back");
  const n = nodes(rows);
  assert.equal(n.length, 7);
  assert.deepEqual(n.filter((x) => x.fail).map((x) => x.run ?? x.title), ["r3", "r5"], "a reviewer with findings and a verifier fail carry a stamp");
  assert.deepEqual(n.find((x) => x.run === "r4")!.waits, [{ kind: "quota", text: "Quota wait agy · 1h" }]);
  assert.deepEqual(n.find((x) => x.run === "r5")!.waits, [{ kind: "permission", text: "Permission wait gh pr · 5m" }]);
  assert.equal(n[2].since, "20m");
  assert.equal(n[0].since, null);
  const gap = rows.find((r) => r.kind === "gap");
  assert.deepEqual(gap, { kind: "gap", text: "Waited for your approval · 1h" });
  assert.ok(rows.indexOf(gap!) === rows.length - 2, "the wait sits before the merge");
});

test("a recorded review skip draws its own timeline node with the plan's reason and adds no run time", () => {
  const b = brief([
    run("r1", "planner", 0, { status: "planned" }),
    run("r2", "implementer", 10, { sinceMs: 600_000, status: "awaiting-approval", pr: 9 }),
    { kind: "review.skip", at: iso(20), sinceMs: 600_000, round: 1, issue: 7, pr: 9, text: "Review skipped: self-review is enough" },
  ]);
  const n = nodes(briefView(b, null, NOW).rows);
  assert.equal(n.length, 3);
  assert.deepEqual([n[2].title, n[2].fail, n[2].run, n[2].waits], ["Review skipped: self-review is enough", false, null, []]);
});

test("a lane is the role's badge in the provider's color; an unknown role or provider is neutral", () => {
  const b = brief([run("r1", "reviewer", 0), run("r2", "robot", 1, { provider: "mystery" })]);
  const [known, unknown] = nodes(briefView(b, null, NOW).rows);
  assert.deepEqual(known.badge, { color: AGENT_COLORS.claude.reviewer, icon: ROLE_ICON.reviewer, role: "reviewer" });
  assert.deepEqual(unknown.badge, { color: AGENT_COLORS.other.implementer, icon: null, role: "robot" });
});

test("the pressed run is selected even when the timeline lacks it (no node marked); with none pressed, the newest run", () => {
  assert.equal(selectedRun(ended, "r3"), "r3");
  assert.equal(selectedRun(ended, "gone"), "gone");
  assert.deepEqual(nodes(briefView(ended, "gone", NOW).rows).filter((x) => x.selected), []);
  assert.deepEqual(briefActions(row("failed", { run: "gone" }), selectedRun(ended, "gone")), { retry: true, handOff: false, cancel: false, open: true });
  assert.equal(selectedRun(ended, null), "r5");
  assert.equal(selectedRun(brief([{ kind: "merge", at: iso(0), sinceMs: null, round: 1, issue: 7, text: "x" }]), null), null);
  assert.deepEqual(nodes(briefView(ended, "r3", NOW).rows).filter((x) => x.selected).map((x) => x.run), ["r3"]);
});

test("an empty history has no rows; an open maintainer wait ends the timeline", () => {
  assert.deepEqual(briefView(brief([]), "r1", NOW), { rows: [], selected: "r1" });
  const open = brief([run("r1", "verifier", 0, { status: "pass" })], [{ why: "pass", from: iso(5), to: null, ms: null }]);
  assert.match((briefView(open, "r1", NOW).rows.at(-1) as { text: string }).text, /^Waiting for you/);
});

test("a live run shows its actions; Retry, Hand off and Cancel follow the run's state", () => {
  assert.deepEqual(briefActions(row("running"), "r2"), { retry: false, handOff: false, cancel: true, open: true });
  assert.deepEqual(briefActions(row("suspended"), "r2"), { retry: false, handOff: true, cancel: true, open: true });
  assert.deepEqual(briefActions(row("failed"), "r2"), { retry: true, handOff: false, cancel: false, open: true });
});

test("an ended item has no live actions", () => {
  assert.deepEqual(briefActions(row("recorded"), "r2"), { retry: false, handOff: false, cancel: false, open: true });
});

test("a run that is not the selected one gets no action, and no row gets none", () => {
  const none = { retry: false, handOff: false, cancel: false, open: false };
  assert.deepEqual(briefActions(row("running"), "r3"), none, "the row is r2; the brief selects r3");
  assert.deepEqual(briefActions(null, "r2"), none);
});

test("a run with no conversation offers no Open conversation", () => {
  assert.equal(briefActions(row("running", { agentId: null }), "r2").open, false);
});

test("a run with no issue has no brief to read: the sheet shows the run alone", () => {
  assert.equal(briefIssue(row("running")), 7);
  assert.equal(briefIssue(row("running", { ref: null } as Partial<RunRow>)), null);
  assert.equal(briefIssue(row("running", { ref: { issue: null, pr: null } } as unknown as Partial<RunRow>)), null);
  assert.equal(briefIssue(null), null);
});

const robot = (id: string, run: string | undefined, since: string | null = iso(0)): CardAgent => ({ id, ...(run ? { run } : {}), name: "implement", role: "implementer", provider: "claude", model: "m", status: "running", since, open: "self" });

test("a robot opens the brief on its own run; its row comes from the feed by run id", () => {
  const r2 = row("running");
  const t = robotBrief(robot("agent-9", "r2"), 7, "#7 Title", [row("running", { run: "r1" }), r2]);
  assert.deepEqual([t.issue, t.run, t.row === r2, t.title], [7, "r2", true, "#7 Title"]);
  assert.equal(t.sub, "implementer · claude · m");
  assert.deepEqual(briefActions(t.row, t.run), { retry: false, handOff: false, cancel: true, open: true });
});

test("a robot of an older engine (no run id) finds its row by Paseo agent id; with no row it still names a run", () => {
  const r2 = row("running", { agentId: "agent-9" });
  assert.equal(robotBrief(robot("agent-9", undefined), 7, "t", [r2]).row, r2);
  const lone = robotBrief(robot("r8", "r8"), 7, "t", [row("running")]);
  assert.deepEqual([lone.run, lone.row], ["r8", null]);
  assert.equal(robotBrief(robot("r8", "r8"), 7, "t", null).row, null);
});

test("an older engine's robot with a Paseo agent and no feed row has no run (its id is the agent's); a crate then selects the newest run", () => {
  const lost = robotBrief(robot("agent-9", undefined), 7, "t", []);
  assert.deepEqual([lost.run, lost.row], [null, null]);
  assert.equal(selectedRun(ended, lost.run), "r5");
  const bare = robotBrief({ ...robot("r4", undefined), open: null }, 7, "t", []);
  assert.equal(bare.run, "r4", "no Paseo agent: the id is the run id");
});

test("a run with no feed row gets no action, and a setup robot shows its single run", () => {
  const lone = robotBrief(robot("r8", "r8"), 7, "t", []);
  assert.deepEqual(briefActions(lone.row, lone.run), { retry: false, handOff: false, cancel: false, open: false });
  const setup = robotBrief(robot("r9", "r9"), null, "the repository", []);
  assert.deepEqual([setup.issue, setup.run], [null, "r9"]);
});

test("a crate opens its item with its newest live robot's run selected, else the item's newest run", () => {
  const crate = { issue: 7, title: "Title", agents: [robot("a1", "r1", iso(0)), robot("a2", "r2", iso(5))] };
  const t = crateBrief(crate, [row("running")]);
  assert.deepEqual([t.issue, t.title, t.run], [7, "#7 Title", "r2"]);
  const none = crateBrief({ ...crate, agents: [] }, [row("running")]);
  assert.deepEqual([none.issue, none.title, none.run, none.row], [7, "#7 Title", null, null]);
  assert.equal(selectedRun(ended, none.run), "r5");
});

test("the footer's Issue history opens the same item a crate of that issue opens: the issue's brief, its newest run, no action", () => {
  const t = issueBrief(7);
  const crate = crateBrief({ issue: 7, title: "Title", agents: [] }, [row("running")]);
  // The same item, the same run selection and no row: the brief reads the same `apm.line.brief` for issue 7.
  assert.deepEqual([t.issue, t.run, t.row, t.sub], [crate.issue, crate.run, crate.row, crate.sub]);
  assert.equal(t.title, "#7");
  assert.equal(selectedRun(ended, t.run), "r5");
  assert.deepEqual(briefActions(t.row, t.run), { retry: false, handOff: false, cancel: false, open: false });
});

test("the Runs row opens the same target: its own row and run", () => {
  const r2 = row("failed");
  const t = rowBrief(r2, "Title");
  assert.deepEqual([t.issue, t.run, t.row === r2, t.title], [7, "r2", true, "Title"]);
});

test("the headline reads who and when first, then the run's meta", () => {
  const h = headlineText(row("running", { run: "3983cb65", model: "opus", attempt: 2 }), "you", "12m");
  assert.equal(h.who, "Started by you · 12m ago");
  assert.equal(h.meta, "run 3983cb65 · claude · opus · attempt 2");
  assert.equal(headlineText(row("running", { run: "r9" }), "engine", "5s").meta, "run r9 · claude · attempt 1");
  assert.equal(headlineText(row("running"), "engine", "never").who, "Started by engine");
});

test("the Hand off line has no helper sentence and drops the reset part without a time", () => {
  assert.equal(handOffText("claude", "14:20"), "Waiting for claude quota · resets 14:20");
  assert.equal(handOffText("claude", null), "Waiting for claude quota");
});

test("durations read short: seconds, minutes, hours, days", () => {
  assert.deepEqual([span(45_000), span(12 * 60_000), span(190 * 60_000), span(3_600_000), span(52 * 3_600_000)], ["45s", "12m", "3h 10m", "1h", "2d 4h"]);
});
