// For you › In flight as the client shows it (client/in-flight.ts): pure, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createI18n, t } from "../client/i18n/index.ts";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { actedCards, blockerTerm, fitTags, hasDot, IN_FLIGHT_GROUP, inFlightDetails, inFlightFacts as factsWith, inFlightHasMore, inFlightShown, isReportable, inFlightTags, primaryOf, type InFlightActed, type InFlightFact, type InFlightFactsInput } from "../client/in-flight.ts";
import { dropNeeds, needsPrKeys, type NeedsYouModel } from "../client/needs-you.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import type { InFlightRow } from "../shared/panel.ts";

// The facts in English: the real `t` of the board.
type FactCall = Pick<InFlightFactsInput, "merge" | "now" | "wait" | "timeZone" | "locale"> & { stage: string };
const inFlightFacts = (stage: string, merge: FactCall["merge"], now: number, wait?: FactCall["wait"], timeZone?: string, locale?: string) =>
  factsWith({ stage: stage as InFlightFactsInput["stage"], merge, now, t, wait: wait ?? null, timeZone, locale });
import { inFlightFullText } from "../client/in-flight.ts";
import { whenText } from "../client/follow-ups.ts";
const labels = (facts: ReturnType<typeof factsWith>): string[] => facts.map((f) => f.label);
const classes = (facts: ReturnType<typeof factsWith>): string[] => facts.map((f) => f.class);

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
  assert.deepEqual(inFlightFacts("next", merge({ position: 2 }), NOW), [{ class: "position", label: "position 2", term: "#2" }], "a Next row carries its queue position");
  assert.deepEqual(labels(inFlightFacts("syncing", merge({ step: { n: 1, of: 3, doing: "syncing with main" } }), NOW)), ["1/3"]);
  assert.deepEqual(labels(inFlightFacts("syncing", merge({ step: { n: 2, of: 3, doing: "waiting for CI on abc123" } }), NOW)), ["2/3 waiting for CI"]);
  assert.deepEqual(labels(inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW)), ["3/3"]);
  const until = new Date(NOW + 4 * 60_000 - 1000).toISOString();
  assert.deepEqual(labels(inFlightFacts("backing-off", merge({ until, why: "base branch moved", attempts: 2 }), NOW)), ["retry in 4 m", "base branch moved", "attempt 2 of 5"]);
  assert.deepEqual(labels(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW)), ["a runtime hold"]);
  assert.deepEqual(labels(inFlightFacts("held", merge({ why: "main is red", paused: "main is red" }), NOW)), ["paused: main is red"], "a held reason that is the pause shows once, as the queue pause");
  assert.deepEqual(labels(inFlightFacts("next", merge({ paused: "main is red" }), NOW)), ["paused: main is red"]);
  assert.deepEqual(inFlightFacts("merging", merge({ why: "merging now" }), NOW), [], "a moving stage shows no reason");
  assert.deepEqual(inFlightFacts("next", merge({ why: "ready", clears: "x" }), NOW), [], "a moving stage shows no clears");
  // A row with no structured fact (an older engine) gets its classes from the wire fields, with no legacy line.
  assert.deepEqual(classes(inFlightFacts("syncing", merge({ step: { n: 1, of: 3, doing: "x" } }), NOW)), ["step"]);
  assert.deepEqual(classes(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW)), ["reason"]);
});

test("#1938 AC-1/AC-6: a held or waiting row shows why and what clears it, once", () => {
  const hold = merge({ why: "Working, but Manual: no agent hands over", clears: "you remove Working, or hand the issue back to APM" });
  assert.deepEqual(labels(inFlightFacts("held", hold, NOW)), ["Working, but Manual: no agent hands over", "clears when you remove Working, or hand the issue back to APM"]);
  assert.deepEqual(labels(inFlightFacts("coding", merge({ why: "checks pending", clears: "the checks finish" }), NOW)), ["checks pending", "clears when the checks finish"]);
  assert.deepEqual(labels(inFlightFacts("held", merge({ why: "main is red", clears: null, paused: "main is red" }), NOW)), ["paused: main is red"], "no clears: none shown");
  assert.deepEqual(labels(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW)), ["a runtime hold"], "an older feed has no clears");
});

test("AC-5 (#1882): a PR in Recently merged is no In flight row and no stand-in", () => {
  const sources = [{ repo: REPO, inFlight: [row(1, "coding"), row(2, "merging")], recentlyMerged: [{ pr: 2 }], acted: [{ pr: 3, title: "Three", issues: [], updatedAt: null, act: "approve" as const }, { pr: 2, title: "Two", issues: [], updatedAt: null, act: "approve" as const }] }];
  assert.deepEqual(prs(inFlightShown(sources, new Set())).sort(), [1, 3]);
  assert.deepEqual(prs(inFlightShown([{ ...sources[0], recentlyMerged: [] }], new Set())).sort(), [1, 2, 3], "without a merge PR 2 stays");
});

// The row is a horizontal container. The press target holds the title line, a tag line that never wraps while
// the row is closed, and the details. The expand control is its sibling (never a child), with the expanded state. The
// tags are measured on hidden copies that screen readers skip.
test("#2796 AC-4/AC-5: the row press and the expand control are siblings; the tag line does not wrap; hidden copies measure", () => {
  const src = readFileSync(new URL("../client/InFlight.tsx", import.meta.url), "utf8");
  const rowStart = src.indexOf("function Row(");
  const rowEnd = src.indexOf("function ExpandControl(");
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  const rowBody = src.slice(rowStart, rowEnd);
  assert.match(rowBody, /<View style=\{\{ flexDirection: "row" \}\}>\s*<Press accessibilityRole="button" accessibilityLabel=\{label\} onPress=\{target\.go\}/, "a row container holds the press target");
  assert.match(rowBody, /<\/Press>\s*\{hasControl \? <ExpandControl open=\{open\} label=\{t\("inFlight\.row\.details", \{ pr: n \}\)\} controls=\{open \? detailsId : undefined\} onPress=\{onToggle!\} \/> : null\}/, "the control follows the press target as a sibling, with one label for both states");
  // The details follow the press target and the control, outside the press: a screen reader reaches them after the
  // control, and a tap on them opens nothing.
  assert.match(rowBody, /<\/Press>\s*\{hasControl \? <ExpandControl[^\n]*\n\s*<\/View>\s*\{hasControl \? <DetailLines id=\{detailsId\}/, "the details come after the row container");
  const press = rowBody.slice(rowBody.indexOf("<Press"), rowBody.indexOf("</Press>"));
  assert.doesNotMatch(press, /DetailLines/, "the press target holds no details");
  assert.match(rowBody, /flexWrap: open \? "wrap" : "nowrap"/, "the closed tag line stays on one line");
  assert.match(rowBody, /aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"/, "the hidden copies are hidden from screen readers and presses");
  assert.match(rowBody, /fitTags\(\{ line, chip: widths\.chip,/);
  assert.match(rowBody, /<View key=\{measureKey\}/, "the copies mount again only when the terms or the language change");
  const control = src.slice(rowEnd, src.indexOf("const GROUP_LABEL"));
  assert.match(control, /<Press accessibilityRole="button" aria-expanded=\{open\} accessibilityState=\{\{ expanded: open \}\} accessibilityLabel=\{label\} onPress=\{onPress\} \{\.\.\.controlled\}/);
  assert.match(control, /\{ "aria-controls": controls \}/, "the control names the open details");
  assert.match(src, /<Animated\.View nativeID=\{id\}/, "the details carry the id that the control names");
  assert.equal(t("inFlight.row.details", { pr: 63 }), "Details of PR #63", "one stable label");
  assert.match(control, /width: 44, minHeight: 44, alignSelf: "stretch"/, "a 44 px column, the full height of lines 1 and 2");
  const view = src.slice(src.indexOf("function InFlightRowView("), src.indexOf("function Row("));
  assert.match(view, /inFlightFacts\(\{ stage: row\.stage, merge: row\.merge, now, t, wait: row\.wait, timeZone, locale: getLanguage\(\) \}\)/);
  assert.match(view, /inFlightFullText\(row\.stage, row\.merge, now, t, row\.wait\)/, "the row label keeps the full joined text");
});

test("#2527 AC-2: the step never shows the engine doing text or the stage word", () => {
  for (const [n, of_, want] of [[1, 3, "1/3"], [2, 3, "2/3 waiting for CI"], [3, 3, "3/3"]] as const) {
    const facts = inFlightFacts("syncing", merge({ step: { n, of: of_, doing: "syncing with main" } }), NOW);
    assert.deepEqual(labels(facts), [want]);
    assert.ok(!labels(facts).join(" ").toLowerCase().includes("syncing with main"), "no engine doing text");
  }
  const doing = labels(inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW)).join(" ");
  assert.ok(!doing.toLowerCase().includes("merging merging"), "no repeated stage word");
});

test("#2527 AC-4: a queued row shows its kind, queue place and refusal; a conflict row without clears shows its clearing", () => {
  assert.deepEqual(
    labels(inFlightFacts("queued", null, NOW, { kind: "ci-fix", position: 2, why: "capacity: 2 of 2 implementer slots busy" })),
    ["CI fix", "#2 in queue", "capacity: 2 of 2 implementer slots busy"],
  );
  assert.deepEqual(
    labels(inFlightFacts("queued", null, NOW, { kind: "sync", position: null, why: null })),
    ["Sync with main", "waits for the agent's next turn"],
  );
  assert.deepEqual(
    labels(inFlightFacts("conflict", null, NOW)),
    ["clears when the branch merges main without conflicts"],
  );
  assert.deepEqual(
    labels(inFlightFacts("conflict", merge({ why: "Merge conflict" }), NOW)),
    ["Merge conflict", "clears when the branch merges main without conflicts"],
  );
  assert.deepEqual(
    labels(inFlightFacts("conflict", merge({ clears: "the branch merges main" }), NOW)),
    ["clears when the branch merges main"],
    "an explicit clears fact wins",
  );
});

test("#2624 AC-1/AC-2: reviewer wait shows as one tag and the approval hint stays in the full text", () => {
  const why = "waiting for 1 of 1 reviewer (running); a maintainer approval of the current head skips them";
  const clears = "the reviewers report and the implementer addresses their findings";
  const facts = inFlightFacts("reviewing", merge({ why, clears, reviewers: { open: 1, planned: 1, statuses: ["running"] } }), NOW);
  assert.deepEqual(classes(facts), ["reviewers", "clears"]);
  assert.deepEqual(labels(facts), ["Review 1/1 · running", `clears when ${clears}`]);
  assert.equal(facts[0].detail, why);
  const full = inFlightFullText("reviewing", merge({ why, clears }), NOW, t);
  assert.ok(full.join(" · ").includes("a maintainer approval of the current head skips them"), "the hint stays in the full text");
  assert.ok(!labels(facts).join(" ").includes("skips them"), "the hint stays out of the tags");
});

test("#2624 AC-1/AC-5: card 2 shows capacity once and quota once with one reset time", () => {
  const resetsAt = "2026-12-30T16:50:44Z";
  const wait = {
    kind: "sync" as const,
    position: 4,
    why: "capacity: 5 of 5 implementer slots busy",
    fact: { kind: "capacity", role: "implementer", busy: 5, cap: 5, provider: null, window: null, percent: null, threshold: null, resetsAt: null, by: null },
  };
  const m = merge({
    why: "the implementer has 2 event(s) waiting (review-fix, sync-main)",
    clears: "the implementer handles its waiting events",
    inbox: {
      count: 2,
      kinds: ["review-fix", "sync-main"],
      refusal: { kind: "paused" as const, role: null, busy: null, cap: null, provider: "codex", window: null, percent: null, threshold: null, resetsAt: null, by: "engine" },
    },
  });
  const quotaAt = resetsAt;
  const m2 = {
    ...m,
    inbox: {
      count: 2,
      kinds: ["review-fix", "sync-main"],
      refusal: { kind: "quota" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: 90, resetsAt: quotaAt, by: null },
    },
  };
  const timeZone = "UTC";
  const facts = inFlightFacts("queued", m2, NOW, wait, timeZone);
  const capacityTags = facts.filter((f) => f.class === "capacity");
  assert.equal(capacityTags.length, 1, "capacity shows once");
  assert.equal(capacityTags[0].label, "capacity 5/5 implementer");
  const quotaTags = facts.filter((f) => f.class === "quota" || f.class === "paused");
  assert.equal(quotaTags.length, 1, "quota shows once");
  const expectedTime = whenText(quotaAt, timeZone);
  assert.ok(quotaTags[0].label.includes("codex"), "the tag keeps the provider");
  assert.ok(quotaTags[0].label.includes("5-hour"), "the tag keeps the window");
  assert.ok(quotaTags[0].label.includes("91%"), "the tag keeps the percent");
  assert.ok(quotaTags[0].label.includes(expectedTime), "the tag shows the reset time once in the board zone");
  assert.ok(!labels(facts).join(" ").includes("not sent"), "the binding repeat adds no tag");
  const full = inFlightFullText("queued", m, NOW, t, wait);
  assert.ok(full.join(" · ").length > 0, "the full text stays reachable");
});

test("#2624 AC-3/AC-4: the full text stays reachable and a reset time shows once in the board zone", () => {
  const resetsAt = "2026-12-30T16:50:44Z";
  const m = merge({
    why: "paused: codex (quota: 5-hour 91% >= 90%, resets 2026-12-30T16:50:44Z until 2026-12-30T16:50:44.000Z, by engine)",
    clears: "the implementer handles its waiting events",
    inbox: {
      count: 2,
      kinds: ["review-fix", "sync-main"],
      refusal: { kind: "quota" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: 90, resetsAt, by: null },
    },
  });
  const facts = inFlightFacts("queued", m, NOW, { kind: "sync", position: 4, why: null }, "UTC");
  const quotaTags = facts.filter((f) => f.class === "quota" || f.class === "paused");
  assert.equal(quotaTags.length, 1);
  const times = [resetsAt, "2026-12-30T16:50:44.000Z"].filter((s) => quotaTags[0].label.includes(s));
  assert.deepEqual(times, [], "no raw ISO time shows twice; the tag uses the board format");
  assert.ok(quotaTags[0].label.includes(whenText(resetsAt, "UTC")));
});

test("#2638 finding 2: a moving row with a structured fact keeps its attempts and queue pause, but no clears", () => {
  const m = merge({
    why: null,
    clears: "the checks finish",
    attempts: 2,
    paused: "main is red",
    reviewers: { open: 1, planned: 1, statuses: ["running"] },
  });
  for (const stage of ["merging", "syncing", "next"] as const) {
    const facts = inFlightFacts(stage, m, NOW);
    assert.ok(facts.some((f) => f.class === "attempt"), `${stage} keeps its attempt count`);
    assert.ok(facts.some((f) => f.class === "queuePause"), `${stage} keeps its queue pause`);
    assert.ok(!facts.some((f) => f.class === "clears"), `${stage} shows no clears`);
  }
});

test("#2638 finding 3: the quota tag formats the reset time in the board language", () => {
  const resetsAt = "2026-12-30T16:50:44Z";
  const m = merge({
    inbox: {
      count: 1,
      kinds: ["sync-main"],
      refusal: { kind: "quota" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: 90, resetsAt, by: null },
    },
  });
  const facts = inFlightFacts("queued", m, NOW, { kind: "sync", position: 1, why: null }, "UTC", "zh-CN");
  const tag = facts.find((f) => f.class === "quota" || f.class === "paused");
  assert.ok(tag, "a quota tag shows");
  assert.ok(tag.label.includes(whenText(resetsAt, "UTC", "zh-CN")), "the tag uses the board language tag");
});

test("#2638 finding 4: a tag with no reset time or actor shows no dangling segment", () => {
  const quotaNoTime = merge({
    inbox: {
      count: 1,
      kinds: ["sync-main"],
      refusal: { kind: "quota" as const, role: null, busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: null, resetsAt: null, by: null },
    },
  });
  const quotaFacts = inFlightFacts("queued", quotaNoTime, NOW, { kind: "sync", position: 1, why: null }, "UTC");
  const quotaTag = quotaFacts.find((f) => f.class === "quota");
  assert.equal(quotaTag?.label, "codex 5-hour 91%", "no trailing reset-time segment");
  const pausedNoBy = merge({
    inbox: {
      count: 1,
      kinds: ["sync-main"],
      refusal: { kind: "paused" as const, role: null, busy: null, cap: null, provider: "codex", window: null, percent: null, threshold: null, resetsAt: null, by: null },
    },
  });
  const pausedFacts = inFlightFacts("queued", pausedNoBy, NOW, { kind: "sync", position: 1, why: null }, "UTC");
  const pausedTag = pausedFacts.find((f) => f.class === "paused");
  assert.equal(pausedTag?.label, "paused codex", "no trailing actor segment");
  const quotaWith = (resetsAt: string | null) => merge({
    inbox: {
      count: 1,
      kinds: ["sync-main"],
      refusal: { kind: "quota" as const, role: null, busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: null, resetsAt, by: null },
    },
  });
  const waitPaused = (by: string | null) => ({
    kind: "sync" as const,
    position: 1 as number | null,
    why: null as string | null,
    fact: { kind: "paused" as const, role: null, busy: null, cap: null, provider: "codex", window: null, percent: null, threshold: null, resetsAt: null, by },
  });
  const noTimeFacts = inFlightFacts("queued", quotaWith(null), NOW, waitPaused("engine"), "UTC");
  const noTimeTag = noTimeFacts.find((f) => f.class === "paused");
  assert.equal(noTimeTag?.label, "codex 5-hour 91% · paused by engine", "pausedQuotaNoTime keeps the actor");
  const resetsAt = "2026-12-30T16:50:44Z";
  const noByFacts = inFlightFacts("queued", quotaWith(resetsAt), NOW, waitPaused(null), "UTC");
  const noByTag = noByFacts.find((f) => f.class === "paused");
  assert.ok(noByTag, "a merged tag shows without an actor");
  assert.ok(noByTag.label.includes("paused"), "the paused indicator stays without an actor");
  assert.ok(noByTag.label.includes(whenText(resetsAt, "UTC")), "the reset time stays without an actor");
  assert.ok(!noByTag.label.includes("by"), "no dangling actor segment");
  const neitherFacts = inFlightFacts("queued", quotaWith(null), NOW, waitPaused(null), "UTC");
  const neitherTag = neitherFacts.find((f) => f.class === "paused");
  assert.equal(neitherTag?.label, "codex 5-hour 91% · paused", "the paused indicator stays without time or actor");
});

// Grouped tags in two lines (docs/design.md 2.3).
const zhI18n = createI18n(CATALOGS);
zhI18n.setLanguage("zh-CN");
const tZh = zhI18n.t;

test("#2862: quota labels and terms round only the displayed percent", () => {
  for (const [locale, translate] of [["en", t], ["zh-CN", tZh]] as const) {
    for (const [percent, expected] of [[89.15656659999999, "89%"], [89.6, "90%"], [null, "0%"]] as const) {
      for (const resetsAt of [null, "2026-12-30T16:50:44Z"]) {
        const refusal = {
          kind: "quota" as const, role: null, busy: null, cap: null, provider: "codex",
          window: "5-hour", percent, threshold: null, resetsAt, by: null,
        };
        for (const by of [undefined, null, "engine"]) {
          const wait = {
            kind: "sync" as const, position: 1, why: null,
            fact: by === undefined ? null : {
              ...refusal, kind: "paused" as const, window: null, percent: null, resetsAt: null, by,
            },
          };
          const facts = factsWith({
            stage: "queued", merge: merge({ inbox: { count: 1, kinds: ["sync-main"], refusal } }),
            now: NOW, wait, timeZone: "UTC", locale, t: translate,
          });
          const tag = facts.find((f) => f.class === (by === undefined ? "quota" : "paused"));
          assert.ok(tag);
          assert.equal(tag.label.includes(expected), true, tag.label);
          assert.ok(tag.term);
          assert.ok(tag.term.includes(expected), tag.term);
          assert.ok(tag.label.includes("5-hour"));
          assert.ok(tag.term?.includes("codex"));
          if (resetsAt) assert.ok(tag.label.includes(whenText(resetsAt, "UTC", locale)));
          if (by) assert.ok(tag.label.includes(by));
          assert.equal(refusal.percent, percent);
        }
      }
    }
  }
});

const card2 = () => {
  const wait = {
    kind: "sync" as const, position: 4, why: "capacity: 5 of 5 implementer slots busy",
    fact: { kind: "capacity" as const, role: "implementer", busy: 5, cap: 5, provider: null, window: null, percent: null, threshold: null, resetsAt: null, by: null },
  };
  const m = merge({
    why: "the implementer has 2 event(s) waiting (review-fix, sync-main)",
    clears: "the implementer handles its waiting events",
    code: "implementer-inbox",
    inbox: {
      count: 2, kinds: ["review-fix", "sync-main"],
      refusal: { kind: "quota" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: "5-hour", percent: 91, threshold: 90, resetsAt: "2026-12-30T16:50:44Z", by: null },
    },
  });
  // The wait is paused for the same provider as the quota: the two merge into one tag.
  const paused = { ...wait, why: null, fact: { ...wait.fact, kind: "paused" as const, provider: "codex", by: "engine", role: null, busy: null, cap: null } };
  // Card 2 as in 2.3.0: capacity on the wait, a provider pause as the inbox refusal.
  const card = merge({
    ...m,
    inbox: {
      count: 2, kinds: ["review-fix", "sync-main"],
      refusal: { kind: "paused" as const, role: null, busy: null, cap: null, provider: "codex", window: null, percent: null, threshold: null, resetsAt: null, by: "engine" },
    },
  });
  return { wait, paused, m, card };
};
const tagsOf = (stage: InFlightRow["stage"], facts: ReturnType<typeof factsWith>, code?: string | null) => {
  const { primary, secondary } = inFlightTags(stage, facts, code);
  return { primary: primary?.term ?? null, secondary: secondary.map((f) => f.term) };
};

test("#2796 AC-2: each fact class maps to exactly one of the five groups", () => {
  const groups = new Set(["blocker", "merge", "review", "agent", "limits"]);
  const all = ["step", "retry", "position", "waitKind", "queuePosition", "reviewers", "inbox", "capacity", "quota", "paused", "probe", "reason", "clears", "attempt", "queuePause"];
  assert.deepEqual(Object.keys(IN_FLIGHT_GROUP).sort(), [...all].sort(), "every class has a group, and no class is left over");
  for (const c of all) assert.ok(groups.has(IN_FLIGHT_GROUP[c as keyof typeof IN_FLIGHT_GROUP]), `${c} is in one of the five groups`);
  const { wait, m } = card2();
  const until = new Date(NOW + 3 * 60_000).toISOString();
  for (const facts of [
    inFlightFacts("queued", m, NOW, wait, "UTC"),
    inFlightFacts("backing-off", merge({ until, why: "base moved", clears: "the back-off ends", attempts: 2, code: "backoff" }), NOW),
    inFlightFacts("reviewing", merge({ why: "waiting for 1 of 1 reviewer (running)", reviewers: { open: 1, planned: 1, statuses: ["running"] } }), NOW),
  ]) {
    for (const f of facts) assert.ok(groups.has(IN_FLIGHT_GROUP[f.class]), `${f.class} has a group`);
  }
});

test("#2796 AC-3: the primary rule picks at most one primary tag for each stage", () => {
  const until = new Date(NOW + 3 * 60_000 - 1000).toISOString();
  const { wait, paused, m } = card2();
  const cases: [string, InFlightRow["stage"], ReturnType<typeof factsWith>, string | null, string | null][] = [
    ["moving step", "merging", inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW), null, "3/3"],
    ["syncing step, short", "syncing", inFlightFacts("syncing", merge({ step: { n: 2, of: 3, doing: "x" } }), NOW), "syncing", "2/3 CI"],
    ["Next position", "next", inFlightFacts("next", merge({ position: 2 }), NOW), null, "#2"],
    ["back-off retry", "backing-off", inFlightFacts("backing-off", merge({ until, why: "base moved", clears: "x", attempts: 2, code: "backoff" }), NOW), "backoff", "retry 3 m"],
    ["a pause before capacity", "queued", inFlightFacts("queued", m, NOW, paused, "UTC"), "implementer-inbox", "codex paused 91%"],
    ["quota before capacity", "queued", inFlightFacts("queued", m, NOW, wait, "UTC"), "implementer-inbox", "codex 91%"],
    ["capacity", "queued", inFlightFacts("queued", null, NOW, wait), null, "slots 5/5"],
    ["the term of the hold code", "held", inFlightFacts("held", merge({ why: "a runtime hold on the PR or its issue", clears: "the maintainer lifts the hold", code: "runtime-hold" }), NOW), "runtime-hold", "hold"],
    ["the reviewers tag for the reviewers code", "reviewing", inFlightFacts("reviewing", merge({ why: "waiting for 1 of 1 reviewer (running)", code: "reviewers", reviewers: { open: 1, planned: 1, statuses: ["running"] } }), NOW), "reviewers", "review 1/1"],
    ["a queued place", "queued", inFlightFacts("queued", null, NOW, { kind: "fix", position: 3, why: null }), null, "#3 in queue"],
    ["a code that repeats the stage word", "verifying", inFlightFacts("verifying", merge({ why: "the verifier is still checking head abc", code: "verifier-running" }), NOW), "verifier-running", null],
    ["a reason without a code (older engine)", "verifying", inFlightFacts("verifying", merge({ why: "checks are pending", clears: "the checks finish" }), NOW), null, null],
    ["a code this client does not know (newer engine)", "held", inFlightFacts("held", merge({ why: "a new hold", code: "some-new-hold" }), NOW), "some-new-hold", null],
  ];
  for (const [name, stage, facts, code, want] of cases) {
    const { primary, secondary } = inFlightTags(stage, facts, code);
    assert.equal(primary?.term ?? null, want, name);
    assert.ok(!secondary.includes(primary as never), `${name}: the primary is not also a secondary tag`);
    assert.ok(primaryOf(stage, facts, code) === (primary ? facts.indexOf(primary) : -1), `${name}: one primary index`);
  }
  assert.deepEqual(tagsOf("verifying", inFlightFacts("verifying", merge({ why: "checks are pending", clears: "the checks finish" }), NOW)), { primary: null, secondary: ["reason"] }, "an older reason shows as the secondary tag `reason`");
});

test("#2796 AC-3/AC-4: card 2 shows short terms in group order, and the clears text has no tag", () => {
  const { wait, paused, m, card } = card2();
  const facts = inFlightFacts("queued", card, NOW, wait, "UTC");
  assert.deepEqual(tagsOf("queued", facts, "implementer-inbox"), { primary: "codex paused", secondary: ["Sync", "#4 in queue", "2 events", "slots 5/5"] });
  const zh = factsWith({ stage: "queued", merge: card, now: NOW, t: tZh, wait, timeZone: "UTC", locale: "zh-CN" });
  assert.deepEqual(tagsOf("queued", zh, "implementer-inbox"), { primary: "codex 已暂停", secondary: ["同步", "队列第 4 位", "2 项待办", "名额 5/5"] });
  assert.deepEqual(tagsOf("queued", inFlightFacts("queued", m, NOW, paused, "UTC"), "implementer-inbox").primary, "codex paused 91%", "a pause and a quota of one provider are one tag");
  const until = new Date(NOW + 3 * 60_000 - 1000).toISOString();
  const backoff = inFlightFacts("backing-off", merge({ until, why: "the merge failed: base branch moved", clears: "the back-off ends", attempts: 2, code: "backoff" }), NOW);
  assert.deepEqual(tagsOf("backing-off", backoff, "backoff"), { primary: "retry 3 m", secondary: ["try 2/5"] }, "the stage code shows no reason tag");
});

test("#2796 AC-3: a hold code gives its term; a code that repeats the stage word gives none", () => {
  assert.equal(blockerTerm("no-approval", "held", t), "needs approval");
  assert.equal(blockerTerm("runtime-hold", "held", t), "hold");
  for (const code of ["blocked", "conflicting", "verifier-fail", "checks-red", "verifier-running", "backoff", "syncing"]) {
    assert.equal(blockerTerm(code, "held", t), null, `${code} repeats the stage word`);
  }
  assert.equal(blockerTerm("checks-pending", "pending-ci", t), null, "CI running already says it");
  assert.equal(blockerTerm("checks-pending", "verifying", t), "checks running");
  assert.equal(blockerTerm(null, "held", t), "reason", "no code: an older engine");
  assert.equal(blockerTerm("a-new-code", "held", t), "reason", "an unknown code falls back to `reason`");
  assert.equal(blockerTerm("runtime-hold", "held", tZh), "人工挂起");
});

test("#2796 AC-5: the details list one line per group, Blocker first, with the clears text apart", () => {
  const { wait, card } = card2();
  const details = inFlightDetails(inFlightFacts("queued", card, NOW, wait, "UTC"));
  assert.deepEqual(details.map((d) => d.group), ["blocker", "agent", "limits"]);
  assert.equal(details[0].text, "", "the inbox tag covers the reason");
  assert.equal(details[0].clears, "clears when the implementer handles its waiting events");
  assert.ok(details[1].text.startsWith("Sync with main · #4 in queue · "), "the full texts of the group");
  const until = new Date(NOW + 3 * 60_000 - 1000).toISOString();
  const backoff = inFlightDetails(inFlightFacts("backing-off", merge({ until, why: "the merge failed: base branch moved", clears: "the back-off ends", attempts: 2, code: "backoff" }), NOW));
  assert.deepEqual(backoff, [
    { group: "blocker", text: "the merge failed: base branch moved", clears: "clears when the back-off ends" },
    { group: "merge", text: "retry in 3 m · attempt 2 of 5", clears: null },
  ]);
});

test("#2796 AC-4: fitTags shows the tags that fit and counts the rest", () => {
  const fit = (line: number, chip: number, tags: number[], floor = 0) => fitTags({ line, chip, floor, tags, more: 24, gap: 4 });
  assert.deepEqual(fit(0, 100, [50, 50]), { shown: 2, chip: 100 }, "not measured yet: every tag, the line clips");
  assert.deepEqual(fit(300, 100, [50, 50]), { shown: 2, chip: 100 }, "everything fits: no count");
  assert.deepEqual(fit(200, 100, [50, 50, 50]), { shown: 1, chip: 100 }, "one tag and the count fit: 100+4+50+4+24 = 182");
  assert.deepEqual(fit(150, 100, [50, 50]), { shown: 0, chip: 100 }, "no tag fits beside the count");
  assert.deepEqual(fit(100, 160, [50], 90), { shown: 0, chip: 90 }, "a wide chip shrinks to its 48 px floor, and the count still shows");
  assert.deepEqual(fit(100, 160, [50], 60), { shown: 0, chip: 72 }, "the chip takes the line less the count");
  assert.deepEqual(fit(100, 160, [], 60), { shown: 0, chip: 100 }, "no tags: the chip takes the line");
});

// The unit that fitTags fits is the stage chip plus its primary term as plain text. The chip is 70 px, the
// term 120 px, the gap 4 px: the unit is 194 px and its floor is the chip plus the gap plus 48 px of the term.
test("#2900 AC-5: fitTags fits the chip plus primary unit and keeps 48 px of the term", () => {
  const chip = 70, term = 120, gap = 4;
  const unit = chip + gap + term;
  const floor = unit - Math.max(0, term - 48);
  assert.equal(floor, chip + gap + 48);
  const fit = (line: number, tags: number[]) => fitTags({ line, chip: unit, floor, tags, more: 24, gap });
  assert.deepEqual(fit(300, [50]), { shown: 1, chip: unit }, "everything fits");
  assert.deepEqual(fit(150, [50]), { shown: 0, chip: 122 }, "the term shrinks to its 48 px floor and the count still shows");
  assert.deepEqual(fit(100, [50]), { shown: 0, chip: 122 }, "a line narrower than the floor keeps the floor");
  assert.deepEqual(fit(300, [50, 50]), { shown: 1, chip: unit }, "one fact beside the unit and the count: 194+4+50+4+24 = 276 <= 300");
});

test("#2900 AC-4: the expand control shows only when the details add text", () => {
  const fact = (over: Partial<InFlightFact> & Pick<InFlightFact, "class">): InFlightFact => ({ label: "x", term: "x", ...over });
  assert.equal(inFlightHasMore([], 0), false, "no facts, no control");
  assert.equal(inFlightHasMore([fact({ class: "reason", label: "the checks are red for 2 jobs", term: "reason" })], 0), true, "a longer full text");
  assert.equal(inFlightHasMore([fact({ class: "capacity", detail: "capacity: 2 of 2 busy", term: "2/2", label: "2/2" })], 0), true, "a detail that differs from its term");
  assert.equal(inFlightHasMore([fact({ class: "clears", label: "clears when x", term: null })], 0), true, "a fact with no term");
  assert.equal(inFlightHasMore([fact({ class: "waitKind", label: "CI fix", term: "CI fix" })], 2), true, "facts hidden behind +N");
  // The real fact builder: these rows show every fact in full, so they have no control.
  const queued = inFlightFacts("queued", null, NOW, { kind: "ci-fix", position: 2, why: null });
  assert.deepEqual(queued.map((f) => f.term), ["CI fix", "#2 in queue"]);
  assert.ok(queued.every((f) => (f.detail ?? f.label) === f.term), "each full text is its term");
  assert.equal(inFlightHasMore(queued, 0), false, "a Queued row with a kind and a queue place");
  const moving = inFlightFacts("merging", merge({ step: { n: 3, of: 3, doing: "merging" } }), NOW);
  assert.equal(inFlightHasMore(moving, 0), false, "a merging row with its step");
  // A capacity fact has a longer full text than its term (`slots 2/2`), so its row has the control.
  const capacity = inFlightFacts("queued", null, NOW, { kind: "ci-fix", position: 2, why: "capacity: 2 of 2 implementer slots busy" });
  assert.equal(inFlightHasMore(capacity, 0), true, "a capacity row");
  assert.equal(inFlightHasMore(inFlightFacts("conflict", merge({ clears: null }), NOW), 0), true, "a conflict row has a clears fact");
});

test("#2900 AC-1/AC-2: one bordered chip; the facts are plain meta text", () => {
  const src = readFileSync(new URL("../client/InFlight.tsx", import.meta.url), "utf8");
  const meta = src.slice(src.indexOf("function MetaText("), src.indexOf("function ChipUnit("));
  assert.doesNotMatch(meta, /borderWidth/, "a fact has no border");
  assert.match(meta, /fontSize: type\.meta\.fontSize, fontWeight: "500", color: c\.foregroundMuted/, "12/500 muted");
  const unit = src.slice(src.indexOf("function ChipUnit("), src.indexOf("function StageChip("));
  assert.doesNotMatch(unit, /borderWidth/, "the primary term has no border");
  assert.match(unit, /fontWeight: "600", color: c\.foreground/, "the primary is 12/600 foreground");
  assert.equal(src.match(/borderWidth: 1/g)?.length, 1, "the stage chip is the only bordered element");
  // The wiring: the visible line and the hidden copy call the same rule, and only a reportable fit reaches Row.
  assert.equal(src.match(/dot=\{hasDot\(i, Boolean\(primary\?\.term\)\)\}/g)?.length, 2, "the visible fact and its hidden copy use one dot rule");
  assert.match(src, /if \(reportable\) onHidden\?\.\(closedHidden\)/);
});

test("#2900 finding 2: the hidden count is reported only from a measured fit", () => {
  assert.equal(isReportable(3, false, 300), false, "facts, copies not measured again: keep the last count");
  assert.equal(isReportable(3, true, 0), false, "facts, line not known yet");
  assert.equal(isReportable(3, true, 300), true, "a measured fit");
  assert.equal(isReportable(0, false, 0), true, "no facts: nothing to measure, so the count is 0 at once");
});

test("#2900 finding 3: the first fact has no dot without a primary term, in the line and in its copy", () => {
  assert.equal(hasDot(0, false), false);
  assert.equal(hasDot(1, false), true);
  assert.equal(hasDot(0, true), true);
});
