// For you › In flight as the client shows it (client/in-flight.ts): pure, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { t } from "../client/i18n/index.ts";
import { actedCards, inFlightFacts as factsWith, inFlightShown, type InFlightActed } from "../client/in-flight.ts";
import { dropNeeds, needsPrKeys, type NeedsYouModel } from "../client/needs-you.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import type { InFlightRow } from "../shared/panel.ts";

// The facts in English: the real `t` of the board.
const inFlightFacts = (...args: [Parameters<typeof factsWith>[0], Parameters<typeof factsWith>[1], number, Parameters<typeof factsWith>[4]?]) => factsWith(args[0], args[1], args[2], t, args[3]);

const NOW = Date.parse("2026-12-24T10:00:00Z");
const REPO = "acme/widgets";
const row = (pr: number, stage: InFlightRow["stage"], merge: InFlightRow["merge"] = null, wait: InFlightRow["wait"] = null): InFlightRow =>
  ({ pr, title: `Change ${pr}`, stage, reason: "", position: 0, merge, wait, issues: [], updatedAt: null });
const merge = (over: Partial<NonNullable<InFlightRow["merge"]>> = {}) => ({ why: null, until: null, step: null, attempts: null, position: null, paused: null, ...over });
const prs = (rows: ReturnType<typeof inFlightShown>) => rows.map((x) => x.row.pr);

test("AC-4: In flight keeps the server order, and a PR in Needs you is never an In flight row", () => {
  const H = "a".repeat(40);
  const forYou = classifyForYou({
    prs: [
      { pr: 1, headSha: H, states: ["Working"], managed: true, checks: "pending", verdict: "none" },
      { pr: 2, headSha: H, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass" },
      { pr: 3, headSha: H, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", approved: true },
      { pr: 4, headSha: H, states: ["PendingReview"], managed: true, checks: "fail", verdict: "none" },
    ],
    mergeQueue: { prs: [{ pr: 3, head: H, stage: "next", position: 1, why: "ready", needsYou: false }], holds: [], merged: [] },
  } as unknown as Parameters<typeof classifyForYou>[0]);
  const sources = [{ repo: REPO, needsYou: forYou.needsYou as never, inFlight: forYou.inFlight }];
  const shown = inFlightShown(sources, needsPrKeys(sources));
  assert.deepEqual(prs(shown), forYou.inFlight.map((r) => r.pr), "the rows are the server's, in its order");
  assert.equal(prs(shown)[0], 3, "the queued PR leads: it is closest to merge");
  const needs = needsPrKeys(sources);
  assert.ok(needs.size > 0, "PR 2 waits on the maintainer");
  for (const x of shown) assert.ok(!needs.has(`${REPO}#${x.row.pr}`), `PR ${x.row.pr} shows in one group only`);
});

test("inFlightShown: a row that Needs you also shows is left out (no PR in two places)", () => {
  const sources = [{ repo: REPO, inFlight: [row(1, "merging"), row(2, "coding")] }];
  assert.deepEqual(prs(inFlightShown(sources, new Set([`${REPO}#2`]))), [1]);
});

const acted9 = (act: InFlightActed["act"] = "approve"): InFlightActed => ({ pr: 9, title: "Fix it", issues: [], updatedAt: null, act });

test("inFlightShown: a PR the user just approved shows as Approved at its stage's place until a push places it", () => {
  const rows = [row(1, "merging"), row(2, "next"), row(5, "coding")];
  const shown = inFlightShown([{ repo: REPO, inFlight: rows, acted: [acted9()] }], new Set());
  assert.deepEqual(prs(shown), [1, 2, 9, 5], "after the queue, before the agent work");
  assert.equal(shown[2].row.stage, "approved");
  assert.equal(shown[2].row.title, "Fix it");
  // A push that placed the PR wins: the PR shows once, at the server's place.
  const placed = inFlightShown([{ repo: REPO, inFlight: [row(9, "next"), row(5, "coding")], acted: [acted9()] }], new Set());
  assert.deepEqual(prs(placed), [9, 5]);
  assert.equal(placed[0].row.stage, "next");
  // A revise request goes back to its agent; an accepted design is coded; a card Needs you still shows adds nothing.
  assert.equal(inFlightShown([{ repo: REPO, inFlight: rows, acted: [acted9("revise")] }], new Set()).find((x) => x.row.pr === 9)?.row.stage, "changes-requested");
  assert.equal(inFlightShown([{ repo: REPO, inFlight: rows, acted: [acted9("accept")] }], new Set()).find((x) => x.row.pr === 9)?.row.stage, "coding");
  assert.deepEqual(prs(inFlightShown([{ repo: REPO, inFlight: rows, acted: [acted9()] }], new Set([`${REPO}#9`]))), [1, 2, 5]);
});

// The PR list is empty while its read fails, so a stand-in from it would leave an approved PR in neither group.
// The stand-in comes from the Needs you card the act overlay drops, with no PR list at all.
test("a card the PR act overlay drops from Needs you is an In flight stand-in, with no PR list", () => {
  const card = { key: "pr:9", category: "pr", kind: "pr", pr: 9, title: "Fix it", reason: "Passed", code: "ready", draft: false, issues: [4], updatedAt: null, hold: null } as const;
  const hold = { key: "pr:7", category: "pr", kind: "mergeHold", pr: 7, title: "Held", reason: "held", entry: {} } as const;
  const model = { items: [card, hold], counts: { pr: 2, question: 0, approval: 0, run: 0 }, total: 2 } as unknown as NeedsYouModel;
  const actedMap = new Map([[9, "approve" as const], [7, "approve" as const]]);
  const needsYou = dropNeeds(model, (it) => it.kind === "pr" && actedMap.has(it.pr));
  const acted = actedCards(model, actedMap);
  assert.deepEqual(acted, [{ pr: 9, title: "Fix it", issues: [4], updatedAt: null, act: "approve" }], "only the dropped PR card, never a merge hold");
  const sources = [{ repo: REPO, needsYou, inFlight: [row(5, "coding")], acted }];
  const shown = inFlightShown(sources, needsPrKeys(sources));
  assert.deepEqual(prs(shown), [9, 5], "PR 9 left Needs you and shows here");
  assert.ok(!needsPrKeys(sources).has(`${REPO}#9`));
  assert.ok(needsPrKeys(sources).has(`${REPO}#7`), "the merge hold stays in Needs you and is no stand-in");
  assert.deepEqual(actedCards(null, actedMap), [], "no model, no stand-in");
});

// A button around the title hides its heading role from screen readers. The title stays a heading (Title in client/panel-kit.tsx), and only the chevron is the toggle, with its expanded state.
test("the In flight title is a heading outside the toggle; the chevron button carries the expanded state", () => {
  const src = readFileSync(new URL("../client/InFlight.tsx", import.meta.url), "utf8");
  assert.match(src, /<Title text=\{t\("inFlight\.title"\)\} count=\{items\.length\} right=\{\(\s*<Press accessibilityRole="button" aria-expanded=\{shown\} accessibilityState=\{\{ expanded: shown \}\}/);
  assert.doesNotMatch(src, /<Press[^>]*>\s*<Title/, "no button wraps the title");
});

test("inFlightShown: no rows before the first push", () => {
  assert.deepEqual(inFlightShown([{ repo: REPO, inFlight: null }], new Set()), []);
});

test("A stand-in PR replaces only its own repository's issue", () => {
  const source = { repo: REPO, inFlight: [], inFlightIssues: [{ issue: 9, title: null, agentId: null, stage: "coding" as const }] };
  const shown = inFlightShown([{ ...source, acted: [{ ...acted9(), issues: [9] }] }, { ...source, repo: "other/repo" }], new Set());
  assert.deepEqual(shown.map(x => x.repo), [REPO, "other/repo"]);
  assert.deepEqual(shown[1].row, source.inFlightIssues[0]);
});

test("AC-5: a merge-queue row shows its step, retry, reason, attempts and the queue's pause once each", () => {
  assert.deepEqual(inFlightFacts("coding", null, NOW), []);
  assert.deepEqual(inFlightFacts("next", merge({ position: 2 }), NOW), [], "the chip and the position say it");
  assert.deepEqual(inFlightFacts("syncing", merge({ step: { n: 1, of: 3, doing: "syncing with main" } }), NOW), ["1/3"]);
  assert.deepEqual(inFlightFacts("syncing", merge({ step: { n: 2, of: 3, doing: "waiting for CI on abc123" } }), NOW), ["2/3 waiting for CI"]);
  assert.deepEqual(inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW), ["3/3"]);
  const until = new Date(NOW + 4 * 60_000 - 1000).toISOString();
  assert.deepEqual(inFlightFacts("backing-off", merge({ until, why: "base branch moved", attempts: 2 }), NOW), ["retry in 4 m", "base branch moved", "attempt 2 of 5"]);
  assert.deepEqual(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW), ["a runtime hold"]);
  assert.deepEqual(inFlightFacts("held", merge({ why: "main is red", paused: "main is red" }), NOW), ["main is red"], "a held reason that is the pause shows once");
  assert.deepEqual(inFlightFacts("next", merge({ paused: "main is red" }), NOW), ["paused: main is red"]);
  assert.deepEqual(inFlightFacts("merging", merge({ why: "merging now" }), NOW), [], "a moving stage shows no reason");
  assert.deepEqual(inFlightFacts("next", merge({ why: "ready", clears: "x" }), NOW), [], "a moving stage shows no clears");
});

test("#1938 AC-1/AC-6: a held or waiting row shows why and what clears it, once", () => {
  const hold = merge({ why: "Working, but Manual: no agent hands over", clears: "you remove Working, or hand the issue back to APM" });
  assert.deepEqual(inFlightFacts("held", hold, NOW), ["Working, but Manual: no agent hands over", "clears when you remove Working, or hand the issue back to APM"]);
  assert.deepEqual(inFlightFacts("coding", merge({ why: "checks pending", clears: "the checks finish" }), NOW), ["checks pending", "clears when the checks finish"]);
  assert.deepEqual(inFlightFacts("held", merge({ why: "main is red", clears: null, paused: "main is red" }), NOW), ["main is red"], "no clears: none shown");
  assert.deepEqual(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW), ["a runtime hold"], "an older feed has no clears");
});

test("AC-5 (#1882): a PR in Recently merged is no In flight row and no stand-in", () => {
  const sources = [{ repo: REPO, inFlight: [row(1, "coding"), row(2, "merging")], recentlyMerged: [{ pr: 2 }], acted: [{ pr: 3, title: "Three", issues: [], updatedAt: null, act: "approve" as const }, { pr: 2, title: "Two", issues: [], updatedAt: null, act: "approve" as const }] }];
  assert.deepEqual(prs(inFlightShown(sources, new Set())).sort(), [1, 3]);
  assert.deepEqual(prs(inFlightShown([{ ...sources[0], recentlyMerged: [] }], new Set())).sort(), [1, 2, 3], "without a merge PR 2 stays");
});

test("#2435: InFlightRowView renders two lines (title on line 1; chip, position and facts on line 2)", () => {
  const src = readFileSync(new URL("../client/InFlight.tsx", import.meta.url), "utf8");
  const rowStart = src.indexOf("function InFlightRowView(");
  const chipStart = src.indexOf("function StageChip(");
  assert.ok(rowStart > 0 && chipStart > rowStart);
  const rowBody = src.slice(rowStart, chipStart);
  assert.match(rowBody, /<Press accessibilityRole="button" accessibilityLabel=\{label\} onPress=\{target\.go\}\s+style=\{\{ minHeight: 44,[^}]+\}\}>/);
  assert.doesNotMatch(rowBody, /<Press[^>]*flexDirection:\s*"row"/, "outer Press stacks two lines vertically");
  assert.doesNotMatch(rowBody, /<View style=\{\{ flex: 1 \}\} \/>/, "no flex spacer pushes the chip to the right");
  assert.match(rowBody, /<Text numberOfLines=\{1\}[^>]*>\s*<Text[^>]*>#\{n\}<\/Text>\{title \? ` \$\{title\}` : ""\}\s*<\/Text>\s*<View style=\{\{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space\[2\], minWidth: 0 \}\}>\s*<StageChip stage=\{stage\} \/>\s*\{position \? <Position n=\{position\} \/> : null\}\s*\{facts\.length \? <Text style=\{\{ \.\.\.small, flexShrink: 1, minWidth: 0,[^}]+\}\}>\{facts\.join\(" · "\)\}<\/Text> : null\}\s*<\/View>/);
  assert.doesNotMatch(rowBody, /facts\.length \? <Text numberOfLines/, "line 2 facts wrap instead of clipping");
});

test("#2527 AC-2: the step never shows the engine doing text or the stage word", () => {
  for (const [n, of_, want] of [[1, 3, "1/3"], [2, 3, "2/3 waiting for CI"], [3, 3, "3/3"]] as const) {
    const facts = inFlightFacts("syncing", merge({ step: { n, of: of_, doing: "syncing with main" } }), NOW);
    assert.deepEqual(facts, [want]);
    assert.ok(!facts.join(" ").toLowerCase().includes("syncing with main"), "no engine doing text");
  }
  const doing = inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW).join(" ");
  assert.ok(!doing.toLowerCase().includes("merging merging"), "no repeated stage word");
});

test("#2527 AC-4: a queued row shows its kind, queue place and refusal; a conflict row without clears shows its clearing", () => {
  assert.deepEqual(
    inFlightFacts("queued", null, NOW, { kind: "ci-fix", position: 2, why: "capacity: 2 of 2 implementer slots busy" }),
    ["CI fix", "#2 in queue", "capacity: 2 of 2 implementer slots busy"],
  );
  assert.deepEqual(
    inFlightFacts("queued", null, NOW, { kind: "sync", position: null, why: null }),
    ["Sync with main", "waits for the agent's next turn"],
  );
  assert.deepEqual(
    inFlightFacts("conflict", null, NOW),
    ["clears when the branch merges main without conflicts"],
  );
  assert.deepEqual(
    inFlightFacts("conflict", merge({ why: "Merge conflict" }), NOW),
    ["Merge conflict", "clears when the branch merges main without conflicts"],
  );
  assert.deepEqual(
    inFlightFacts("conflict", merge({ clears: "the branch merges main" }), NOW),
    ["clears when the branch merges main"],
    "an explicit clears fact wins",
  );
});
