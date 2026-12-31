import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_ROLES, PROVIDER_COLOR, ROLE_ICON, type CardAgent } from "../shared/agents.ts";
import { lineBriefSchema, type LineBrief } from "../shared/agents-line.ts";
import { FACTORY } from "../client/agents-line.ts";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { createI18n, t } from "../client/i18n/index.ts";
import { rowOfRecord, type RunRow } from "../shared/contracts.ts";
import { badgeOf, OTHER, handOffTargetLabel, handOffText, queuedHandoffOf, queuedWaitText, staleCredentialsText, headlineAge, headlineText, briefActions, briefIssue, briefView, crateBrief, issueBrief, robotBrief, rowBrief, selectedRun, span, carriesDiagnostics, withDiagnostics, type BriefRow } from "../client/task-brief.ts";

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
  const { rows, selected } = briefView(t,ended, "r2", NOW);
  assert.equal(selected, "r2");
  assert.deepEqual(rows.filter((r) => r.kind === "round"), [{ kind: "round", round: 2 }]);
  const at = rows.findIndex((r) => r.kind === "round");
  assert.equal((rows[at + 1] as { title: string }).title, "Findings back to implement", "the header sits before the first entry of round 2, the hand-back");
  const n = nodes(rows);
  assert.equal(n.length, 7);
  assert.deepEqual(n.filter((x) => x.fail).map((x) => x.run ?? x.title), ["r3", "r5"], "a reviewer with findings and a verifier fail carry a stamp");
  assert.deepEqual(n.find((x) => x.run === "r4")!.waits, [{ kind: "quota", text: "Quota · 1h · agy", label: "Quota · 1h · agy" }]);
  assert.deepEqual(n.find((x) => x.run === "r5")!.waits, [{ kind: "permission", text: "Permission · 5m", label: "Permission · 5m: gh pr" }], "no answer recorded: no who-and-verb part");
  const gap = rows.find((r) => r.kind === "gap" && r.text.startsWith("Waited for"));
  assert.deepEqual(gap, { kind: "gap", text: "Waited for your approval · 1h" });
  assert.ok(rows.indexOf(gap!) === rows.length - 2, "the wait sits before the merge");
});

test("a recorded review skip draws its own timeline node with the plan's reason and adds no run time", () => {
  const b = brief([
    run("r1", "planner", 0, { status: "planned" }),
    run("r2", "implementer", 10, { sinceMs: 600_000, status: "awaiting-approval", pr: 9 }),
    { kind: "review.skip", at: iso(20), sinceMs: 600_000, round: 1, issue: 7, pr: 9, text: "Review skipped: self-review is enough" },
  ]);
  const n = nodes(briefView(t,b, null, NOW).rows);
  assert.equal(n.length, 3);
  assert.deepEqual([n[2].title, n[2].fail, n[2].run, n[2].waits, n[2].badge.icon], ["Review skipped: self-review is enough", false, null, [], "FastForward"]);
});

test("a lane is the role's badge in the provider's color; an unknown role or provider is neutral", () => {
  const b = brief([run("r1", "reviewer", 0), run("r2", "robot", 1, { provider: "mystery" })]);
  const [known, unknown] = nodes(briefView(t,b, null, NOW).rows);
  assert.deepEqual(known.badge, { color: PROVIDER_COLOR.claude, icon: ROLE_ICON.reviewer, role: "reviewer" });
  assert.deepEqual(unknown.badge, { color: PROVIDER_COLOR.other, icon: "Info", role: "robot" });
});

test("a provider's badge has one color for every role, and only the icon tells the roles apart", () => {
  for (const provider of ["claude", "agy"]) {
    const badges = AGENT_ROLES.map((r) => badgeOf(r, provider));
    assert.equal(new Set(badges.map((x) => x.color)).size, 1, `${provider} badge colors`);
    assert.equal(new Set(badges.map((x) => x.icon)).size, AGENT_ROLES.length, `${provider} badge icons`);
  }
  assert.notEqual(badgeOf("planner", "claude").color, badgeOf("planner", "agy").color);
});

test("the gray event badges keep their hex values", () => {
  assert.deepEqual(OTHER, { planner: "#6E6E6E", implementer: "#777777", verifier: "#808080", reviewer: "#888888", setup: "#717171" });
});

// A brief shaped like a real item: a planner, a slot wait, an implementer, one engine rework entry (x2), a fix run, a permission
// wait the maintainer allowed once, and a reviewer that read an older head.
const rework = { kind: "rework", at: iso(60), sinceMs: 1000, round: 2, issue: 7, pr: 9, head: "abcdef1234567", actor: "engine", reason: "conflict", count: 2, text: "PR 9 conflicts with the default branch: sent back ×2" };
const shaped = brief([
  run("r1", "planner", 0, { status: "planned", ended: iso(2) }),
  run("r2", "implementer", 40, { sinceMs: 2_400_000, status: "awaiting-approval", pr: 9, ended: iso(50), slotWait: { ms: 31 * 60_000, busy: [1678, 1697, 1730, 1731, 1732, 1733] } }),
  rework,
  run("r3", "implementer", 65, { round: 2, cause: "rework", ended: iso(80), permissionWaits: [{ from: iso(66), to: iso(88), request: "q", subject: "git push origin agent/issue-7", decision: "allow", answer: "once", by: "maintainer", waitMs: 22 * 60_000 }] }),
  run("r4", "reviewer", 81, { round: 2, status: "reviewed", findings: 1, stale: true, head: "1234567abcdef", pr: 9 }),
]);

test("a rework entry is one engine row with its reason and count; a fix run says what it fixes", () => {
  const n = nodes(briefView(t,shaped, null, NOW).rows);
  const re = n.find((x) => x.title.includes("conflicts"))!;
  assert.equal(re.title, "PR 9 conflicts with the default branch: sent back ×2");
  assert.deepEqual(re.badge, { color: FACTORY.steel, icon: "Cog", role: "engine" });
  assert.equal(n.filter((x) => x.title.includes("conflicts")).length, 1);
  assert.equal(n.find((x) => x.run === "r3")!.title, "Implementer fixed the conflict");
  const refused = brief([{ ...rework, reason: "merge-refused" }, run("r1", "implementer", 70, { cause: "rework", status: "awaiting-approval" })]);
  assert.equal(nodes(briefView(t,refused, null, NOW).rows)[1].title, "Implementer fixed the refused merge");
  const causes = brief([run("a", "implementer", 0, { cause: "review-fix", ended: iso(1) }), run("b", "implementer", 1, { cause: "verify-fix", ended: iso(2) })]);
  assert.deepEqual(nodes(briefView(t,causes, null, NOW).rows).map((x) => x.title), ["Implementer fixed the review findings", "Implementer fixed the verify fail"]);
});

test("every node row has a badge with an icon, from PROVIDER_COLOR, the event grays or FACTORY, whatever its kind", () => {
  const kinds = ["handover", "rework", "merge.queue.added", "merge.start", "merge.done", "merge.failed", "merge.synced", "merged", "review.skip", "closed", "hold", "hold.cleared", "approval", "supervisor.approve", "supervisor.escalate", "supervisor.allow", "fail", "something.new"];
  const ev = (k: string, i: number) => ({ kind: k, at: iso(i), sinceMs: null, round: 1, issue: 7, text: `${k} text`, ...(["handover", "rework", "merge.queue.added", "merge.start", "merge.done", "merge.failed", "merge.synced", "merged"].includes(k) ? { actor: "engine" } : {}) });
  const n = nodes(briefView(t,brief([...kinds.map(ev), run("r1", "robot", 30)]), null, NOW).rows);
  assert.equal(n.length, kinds.length + 1);
  const palette = new Set([...Object.values(FACTORY), ...Object.values(PROVIDER_COLOR), ...Object.values(OTHER)]);
  for (const x of n) {
    assert.ok(x.badge.icon, `${x.title} has an icon`);
    assert.ok(palette.has(x.badge.color), `${x.title} uses a palette color`);
  }
  assert.deepEqual(n.filter((x) => x.badge.icon === "Cog").length, 7, "the engine's steps wear the engine badge; merged wears the merge purple");
  assert.equal(n.find((x) => x.title === "Merged text")!.badge.color, FACTORY.merge);
});

test("a slot wait is a segment before its run with the length, the role and the first busy items; the full list is the label", () => {
  const { rows } = briefView(t,shaped, null, NOW);
  const i = rows.findIndex((r) => r.kind === "gap" && r.text.startsWith("Waited 31m"));
  assert.deepEqual(rows[i], { kind: "gap", text: "Waited 31m for an implementer slot: #1678, #1697, #1730 +3", label: "Waited 31m for an implementer slot: #1678, #1697, #1730, #1731, #1732, #1733" });
  assert.equal((rows[i + 1] as { run: string }).run, "r2", "the segment sits right before the run it delayed");
  const few = brief([run("r1", "planner", 0, { slotWait: { ms: 90_000, busy: [4] } })]);
  assert.equal((briefView(t,few, null, NOW).rows[0] as { text: string }).text, "Waited 2m for a planner slot: #4");
});

test("a gap no wait explains shows from 5 min; a maintainer wait covers its gap and a slot wait its own", () => {
  const b = brief([run("r1", "planner", 0, { ended: iso(1) }), run("r2", "implementer", 19, { ended: iso(20) }), run("r3", "verifier", 23)]);
  const gaps = briefView(t,b, null, NOW).rows.filter((r) => r.kind === "gap").map((r) => (r as { text: string }).text);
  assert.deepEqual(gaps, ["Waited 18m"], "3 min is too short");
  const covered = brief([run("r1", "planner", 0, { ended: iso(1) }), run("r2", "implementer", 40)], [{ why: "needs-user", from: iso(5), to: iso(39), ms: 34 * 60_000 }]);
  assert.deepEqual(briefView(t,covered, null, NOW).rows.filter((r) => r.kind === "gap"), [{ kind: "gap", text: "Waited for your answer · 34m" }]);
  const slot = brief([run("r1", "planner", 0, { ended: iso(1) }), run("r2", "implementer", 40, { slotWait: { ms: 30 * 60_000, busy: [] } })]);
  assert.deepEqual(briefView(t,slot, null, NOW).rows.filter((r) => r.kind === "gap"), [{ kind: "gap", text: "Waited 30m for an implementer slot", label: "Waited 30m for an implementer slot" }]);
});

test("a run's title is words: opened PR, finding count, passed or failed, asks you; an unknown status keeps role and status", () => {
  const titles = (entries: unknown[]) => nodes(briefView(t,brief(entries), null, NOW).rows).map((x) => x.title);
  assert.deepEqual(titles([
    run("a", "planner", 0, { status: "planned" }), run("b", "implementer", 1, { status: "awaiting-approval", pr: 1816 }), run("c", "implementer", 2),
    run("d", "reviewer", 3, { status: "reviewed", findings: 1 }), run("e", "reviewer", 4, { status: "reviewed", findings: 0 }),
    run("f", "verifier", 5, { status: "pass", pr: 1816 }), run("g", "verifier", 6, { status: "fail", pr: 1816 }), run("h", "implementer", 7, { status: "needs-user" }),
    run("i", "implementer", 8, { status: "design-review" }), run("j", "implementer", 9, { ended: iso(9) }), run("k", "robot", 10, { status: "odd" }),
  ]), [
    "Planner planned the work", "Implementer opened PR 1816", "Implementer is working", "Reviewer: 1 finding", "Reviewer: no findings", "Verifier passed PR 1816",
    "Verifier failed PR 1816", "Implementer asks you", "Implementer opened a design draft", "Implementer ended", "Robot odd",
  ]);
});

test("a stale review says it read an older head in its detail line and its label", () => {
  const n = nodes(briefView(t,shaped, null, NOW).rows).find((x) => x.run === "r4")!;
  assert.equal(n.title, "Reviewer: 1 finding");
  assert.equal(n.detail, "claude · m · PR 9 · Older head 1234567");
  assert.match(n.label, /read an older head 1234567/, "a screen reader hears which head");
  assert.doesNotMatch(nodes(briefView(t,shaped, null, NOW).rows).find((x) => x.run === "r2")!.detail ?? "", /Older head/);
});

test("a permission wait is one short line; the maintainer reads `you`; the command is in the accessible label only", () => {
  const n = nodes(briefView(t,shaped, null, NOW, { me: "alice" }).rows).find((x) => x.run === "r3")!;
  assert.deepEqual(n.waits, [{ kind: "permission", text: "Permission · 22m · you allowed once", label: "Permission · 22m · you allowed once: git push origin agent/issue-7" }]);
  assert.match(n.label, /git push origin/);
  const by = (b: string, answer: string) => brief([run("r1", "implementer", 0, { permissionWaits: [{ from: iso(0), to: iso(1), request: "q", subject: "s", decision: "allow", answer, by: b, waitMs: 60_000 }] })]);
  assert.equal(nodes(briefView(t,by("alice", "once"), null, NOW, { me: "alice" }).rows)[0].waits[0].text, "Permission · 1m · you allowed once");
  assert.equal(nodes(briefView(t,by("supervisor", "deny"), null, NOW, { me: "alice" }).rows)[0].waits[0].text, "Permission · 1m · supervisor denied");
  assert.equal(nodes(briefView(t,by("bob", "always"), null, NOW).rows)[0].waits[0].text, "Permission · 1m · bob always allowed");
});

test("the gap clock keeps the latest end: an event or a shorter parallel run inside a long run does not move it back", () => {
  const gaps = (entries: unknown[]) => briefView(t,brief(entries), null, NOW).rows.filter((r) => r.kind === "gap");
  const event = { kind: "supervisor.allow", at: iso(5), sinceMs: null, round: 1, issue: 7, text: "supervisor allowed implementer for a while" };
  assert.deepEqual(gaps([run("r1", "implementer", 0, { ended: iso(60) }), event, run("r2", "reviewer", 62)]), [], "2 min after the run ended");
  const parallel = [run("r1", "implementer", 0, { ended: iso(60) }), run("r2", "reviewer", 1, { ended: iso(10) }), run("r3", "verifier", 62)];
  assert.deepEqual(gaps(parallel), [], "the shorter run ended earlier, the longer one sets the clock");
  assert.deepEqual(gaps([run("r1", "implementer", 0, { ended: iso(60) }), event, run("r2", "reviewer", 80)]), [{ kind: "gap", text: "Waited 20m" }]);
});

test("a fix run that asks, fails or is still working says so before what it fixes", () => {
  const title = (over: Record<string, unknown>) => nodes(briefView(t,brief([run("a", "implementer", 0, { cause: "review-fix", ...over })]), null, NOW).rows)[0].title;
  assert.equal(title({ status: "needs-user" }), "Implementer asks you");
  assert.equal(title({ status: "failed" }), "Implementer failed");
  assert.equal(title({}), "Implementer is fixing the review findings");
  assert.equal(title({ ended: iso(5) }), "Implementer fixed the review findings");
  assert.equal(title({ status: "awaiting-approval" }), "Implementer fixed the review findings");
});

test("a rejected approval has a cross, not a check", () => {
  const approval = (outcome: string) => ({ kind: "approval", at: iso(0), sinceMs: null, round: 1, issue: 7, pr: 9, role: "human", outcome, text: `human ${outcome} PR 9` });
  const icon = (o: string) => nodes(briefView(t,brief([approval(o)]), null, NOW).rows)[0].badge.icon;
  assert.equal(icon("approved"), "Check");
  assert.equal(icon("rejected"), "CircleX");
});

test("an approval row names who decided: you, a login with its avatar, or the supervisor (also on the shared login)", () => {
  const approval = (over: Record<string, unknown>) => ({ kind: "approval", at: iso(0), sinceMs: null, round: 1, issue: 7, pr: 9, role: "human", outcome: "approved", by: "Frees0u1", text: "human approved PR 9", ...over });
  const node = (over: Record<string, unknown>, me: string | null = "Frees0u1") => nodes(briefView(t,brief([approval(over)]), null, NOW, { me }).rows)[0];
  const mine = node({});
  assert.deepEqual([mine.title, mine.avatar], ["You approved PR 9", null]);
  assert.equal(node({ by: "maintainer" }).title, "You approved PR 9");
  const other = node({ by: "octocat" });
  assert.deepEqual([other.title, other.avatar, other.badge.icon], ["octocat approved PR 9", "octocat", "Check"]);
  assert.equal(node({ by: "octocat" }, null).title, "octocat approved PR 9");
  const sup = node({ role: "supervisor" });
  assert.deepEqual([sup.title, sup.avatar, sup.badge.icon], ["Supervisor approved PR 9", null, "Eye"]);
  assert.equal(node({ by: null }).title, "Someone approved PR 9");
  assert.deepEqual([node({ outcome: "rejected" }).title, node({ outcome: "rejected" }).badge.icon], ["You rejected PR 9", "CircleX"]);
  const rejected = node({ outcome: "rejected", by: "octocat" });
  assert.deepEqual([rejected.title, rejected.avatar], ["octocat rejected PR 9", "octocat"]);
  const supRejected = node({ outcome: "rejected", role: "supervisor" });
  assert.deepEqual([supRejected.title, supRejected.badge.icon], ["Supervisor rejected PR 9", "CircleX"]);
  assert.match(mine.label, /You approved PR 9$/);
});

test("a payload without the new fields still parses and draws", () => {
  const n = nodes(briefView(t,ended, null, NOW).rows);
  assert.equal(n.length, 7);
  assert.ok(n.every((x) => x.badge.icon && x.title));
  assert.equal(n[0].title, "Planner planned the work");
});

test("the pressed run is selected even when the timeline lacks it (no node marked); with none pressed, the newest run", () => {
  assert.equal(selectedRun(ended, "r3"), "r3");
  assert.equal(selectedRun(ended, "gone"), "gone");
  assert.deepEqual(nodes(briefView(t,ended, "gone", NOW).rows).filter((x) => x.selected), []);
  assert.deepEqual(briefActions(row("failed", { run: "gone" }), selectedRun(ended, "gone")), { retry: true, handOff: false, cancel: false, open: true });
  assert.equal(selectedRun(ended, null), "r5");
  assert.equal(selectedRun(brief([{ kind: "merge", at: iso(0), sinceMs: null, round: 1, issue: 7, text: "x" }]), null), null);
  assert.deepEqual(nodes(briefView(t,ended, "r3", NOW).rows).filter((x) => x.selected).map((x) => x.run), ["r3"]);
});

test("an empty history has no rows; an open maintainer wait ends the timeline", () => {
  assert.deepEqual(briefView(t,brief([]), "r1", NOW), { rows: [], selected: "r1" });
  const open = brief([run("r1", "verifier", 0, { status: "pass" })], [{ why: "pass", from: iso(5), to: null, ms: null }]);
  assert.match((briefView(t,open, "r1", NOW).rows.at(-1) as { text: string }).text, /^Waiting for you/);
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
  const h = headlineText(t, row("running", { run: "3983cb65", model: "opus", attempt: 2 }), "you", "12m");
  assert.equal(h.who, "Started by you · 12m ago");
  assert.equal(h.meta, "run 3983cb65 · claude · opus · attempt 2");
  assert.equal(headlineText(t, row("running", { run: "r9" }), "engine", "5s").meta, "run r9 · claude · attempt 1");
  assert.equal(headlineText(t, row("running"), "engine", null).who, "Started by engine");
});

test("the headline omits the age when a run has no timestamp in zh-CN and keeps it with a start or admit time", () => {
  const i18n = createI18n(CATALOGS);
  i18n.setLanguage("zh-CN");
  const zh = i18n.t;
  const noTime = row("running", { times: {} });
  assert.equal(headlineAge(noTime, NOW, zh), null);
  assert.equal(headlineText(zh, noTime, "engine", headlineAge(noTime, NOW, zh)).who, "由 engine 启动");
  const withStart = row("running", { times: { started: iso(588) } });
  assert.equal(headlineText(zh, withStart, "engine", headlineAge(withStart, NOW, zh)).who, "由 engine 启动 · 12 分钟前");
  const withAdmit = row("running", { times: { admitted: iso(595) } });
  assert.equal(headlineText(zh, withAdmit, "engine", headlineAge(withAdmit, NOW, zh)).who, "由 engine 启动 · 5 分钟前");
});

test("the Hand off line has no helper sentence and drops the reset part without a time", () => {
  assert.equal(handOffText(t, "claude", "14:20"), "Waiting for claude quota · resets 14:20");
  assert.equal(handOffText(t, "claude", null), "Waiting for claude quota");
});

test("the Hand off line of a stale-credentials run names the conflict and the clearing command, in English and zh-CN (AC-4)", () => {
  assert.equal(staleCredentialsText(t, "claude", "claude"), "Usage shows claude available, but the turn was refused for quota. Stale credentials? Run `apm-flow quota restored claude`");
  const i18n = createI18n(CATALOGS);
  i18n.setLanguage("zh-CN");
  assert.match(staleCredentialsText(i18n.t, "claude", "claude"), /可用.*`apm-flow quota restored claude`/);
});

test("durations read short: seconds, minutes, hours, days", () => {
  assert.deepEqual([span(t, 45_000), span(t, 12 * 60_000), span(t, 190 * 60_000), span(t, 3_600_000), span(t, 52 * 3_600_000)], ["45s", "12m", "3h 10m", "1h", "2d 4h"]);
});

test("a compact feed row takes its delivery and denials from the run record, and keeps the row while the record loads or fails (AC-2)", () => {
  const compact = row("lost", { delivery: { source: "report", lastError: "boom", publishError: null } as RunRow["delivery"], denials: undefined });
  // Loading or a failed read: no record, the feed row stands.
  assert.equal(withDiagnostics(compact, null), compact);
  assert.equal(withDiagnostics(compact, undefined), compact);
  const evidence = [{ at: iso(5), seconds: 3, text: "stalled", error: null }];
  const record = {
    delivery: { source: "report", checked: ["inbox", "pr"], lastError: "boom", published: { stateError: "label refused" }, evidence },
    denials: [{ shape: "git push", rule: "no push" }],
  };
  const full = withDiagnostics(compact, record);
  assert.deepEqual(full.delivery, { source: "report", checked: ["inbox", "pr"], lastError: "boom", publishError: "label refused", evidence });
  assert.deepEqual(full.denials, [{ shape: "git push", rule: "no push" }]);
  assert.equal(full.run, compact.run);
  // The record's own publishError wins over the published state's; empty denials are none.
  const own = withDiagnostics(compact, { delivery: { source: null, publishError: "own", published: { stateError: "other" } }, denials: [] });
  assert.deepEqual(own.delivery, { source: null, checked: null, lastError: null, publishError: "own", evidence: null });
  assert.equal(own.denials, null);
  // A record with no delivery keeps the feed row's delivery.
  assert.deepEqual(withDiagnostics(compact, { run: "r2" }).delivery, compact.delivery);
});

test("a row from a run record or a page carries its diagnostics, so the brief reads the record again only for a compact feed row", () => {
  const compactRow = row("failed", { delivery: { source: "report", lastError: null, publishError: null } as RunRow["delivery"] });
  assert.equal(carriesDiagnostics(compactRow), false);
  assert.equal(carriesDiagnostics(row("failed")), false);
  const fromRecord = rowOfRecord({ run: "r2", role: "implementer", ref: { issue: 7, pr: null }, state: "failed", times: {}, delivery: { source: "report", checked: ["inbox"] } })!;
  assert.equal(carriesDiagnostics(fromRecord), true);
  const noEvidence = rowOfRecord({ run: "r2", role: "implementer", ref: { issue: 7, pr: null }, state: "failed", times: {}, delivery: { source: "report" } })!;
  assert.equal(carriesDiagnostics(noEvidence), true);
  assert.equal(carriesDiagnostics(rowOfRecord({ run: "r2", role: "implementer", ref: null, state: "failed", times: {} })!), false);
});

test("queuedHandoffOf selects a refused queued implementer only when no active or suspended run owns the issue (#2647)", () => {
  const job = {
    role: "implementer", phase: "revise", issue: 2600, pr: 2621, attempt: 1, at: iso(0),
    reasons: ["quota: claude unavailable"], selfClearing: true, provider: "claude", resetsAt: iso(45),
    handoff: [{ target: "codex", available: true, detail: null }],
  };
  const noHandoff = { ...job, issue: 2601, handoff: undefined };
  assert.equal(queuedHandoffOf(2600, [job, noHandoff], []), job, "no run row: selects queued implementer");
  assert.equal(queuedHandoffOf(2600, [job], [row("ended", { ref: { issue: 2600, pr: 2621 } })]), job, "ended run: still selects queued implementer");
  assert.equal(queuedHandoffOf(2600, [job], [row("running", { ref: { issue: 2600, pr: 2621 } })]), null, "active run hides queued handoff");
  assert.equal(queuedHandoffOf(2600, [job], [row("suspended", { ref: { issue: 2600, pr: 2621 } })]), null, "suspended run keeps its own Hand off");
  assert.equal(queuedHandoffOf(2601, [job, noHandoff], []), null, "entry without handoff is ignored");
});

test("queuedWaitText and handOffTargetLabel format quota, pause, and dropped reasons in English and zh-CN (#2647)", () => {
  const base = { role: "implementer", phase: "revise", issue: 2600, pr: 2621, attempt: 1, at: iso(0), reasons: [] as string[], selfClearing: true, provider: "claude", resetsAt: null as string | null, handoff: [] };
  const quotaJob = { ...base, reasons: ["quota: claude unavailable"], resetsAt: "2026-12-31T00:30:00.000Z" };
  assert.match(queuedWaitText(t, quotaJob, Date.parse("2026-12-31T00:00:00.000Z"), "Asia/Singapore"), /Waiting for claude quota · resets .*08:30/);
  const pausedAndQuota = { ...base, reasons: ["paused: claude (maintenance)", "quota: claude unavailable (5h 100% >= 90%)"], resetsAt: "2026-12-31T00:30:00.000Z" };
  assert.match(queuedWaitText(t, pausedAndQuota, Date.parse("2026-12-31T00:00:00.000Z"), "Asia/Singapore"), /Waiting on claude \(paused\) · Waiting for claude quota · resets .*08:30/);
  assert.equal(queuedWaitText(t, { ...base, reasons: ["paused: maintenance"] }, NOW), "Waiting on claude (paused)");
  assert.equal(queuedWaitText(t, { ...base, reasons: ["provider policy: claude is not in the active profile"] }, NOW), "claude is not in the active profile");
  assert.equal(handOffTargetLabel(t, { target: "codex", available: true, detail: null }), "Hand off to codex");
  assert.equal(handOffTargetLabel(t, { target: "agy:gemini", available: false, detail: "paused: maintenance" }), "Hand off to agy:gemini (paused)");
  assert.equal(handOffTargetLabel(t, { target: "muse", available: false, detail: "no quota" }), "Hand off to muse (no quota)");

  const i18n = createI18n(CATALOGS);
  i18n.setLanguage("zh-CN");
  assert.match(queuedWaitText(i18n.t, pausedAndQuota, Date.parse("2026-12-31T00:00:00.000Z"), "Asia/Singapore"), /等待 claude（已暂停） · 等待 claude 额度 · .*08:30重置/);
  assert.equal(queuedWaitText(i18n.t, { ...base, reasons: ["paused: maintenance"] }, NOW), "等待 claude（已暂停）");
  assert.equal(queuedWaitText(i18n.t, { ...base, reasons: ["provider policy: claude is not in the active profile"] }, NOW), "claude 不在当前配置档中");
  assert.equal(handOffTargetLabel(i18n.t, { target: "agy:gemini", available: false, detail: "paused: maintenance" }), "交接给 agy:gemini（已暂停）");
});
