// The quick filter of Needs you (client/needs-you.ts): pure, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { APPLIED_TTL_MS, createApplied } from "../client/applied.ts";
import { actionsLocked, CATEGORY_TAG, dropNeeds, entryFormOf, entryMatchKey, entryRespondFields, entryRoles, entrySaveReady, filterNeeds, handledMeta, patchEntryForm, hideNoteForMark, needsFilter, needsPrKeys, NO_COUNTS, prKey, prRowApproved, prRowReason, showLegacySupervisorNote, showsCategoryTag, SUPERVISOR_STATUS_TAG, sumCounts, supervisorNoteText, supervisorTagLabel } from "../client/needs-you.ts";
import { createI18n, t } from "../client/i18n/index.ts";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { decisionTitleText, ruleGapDecideInput, ruleGapDraft } from "../client/recommendation.ts";
import forYouZhCN from "../client/i18n/zh-CN/for-you.ts";
import { classifyForYou, countNeedsYou } from "../shared/for-you.mjs";
import { decisionSchema, type ForYou, type SupervisorCardStatus } from "../shared/panel.ts";

test("A refused permission answer clears the selection and reads the current items", () => {
  const source = readFileSync(new URL("../client/FollowUpMissingCard.tsx", import.meta.url), "utf8");
  assert.match(source, /setFailure\(message\);\s*setSelected\(\[\]\);\s*void list.refetch\(\)/);
  assert.match(source, /disabled = .*list.isFetching/);
});

test("The missing card shows the reason, and the count and Allow only for a grantable item", () => {
  const source = readFileSync(new URL("../client/FollowUpMissingCard.tsx", import.meta.url), "utf8");
  assert.match(source, /item\.reason \? <Text[^>]*>\{item\.reason\}<\/Text> : null/);
  assert.match(source, /item\.grantable \? <Text[^>]*>\{t\("needsYou\.missing\.count"/);
  assert.match(source, /items\.some\(\(item\) => item\.grantable\) \? \(\s*<Btn kind="accent"/);
});

test("The missing card renders its title from titleMsg, so zh-CN shows the translated title", () => {
  const source = readFileSync(new URL("../client/FollowUpMissingCard.tsx", import.meta.url), "utf8");
  assert.match(source, /decisionTitleText\(decision, render\) \|\| id \|\| decision\.id/);
  assert.match(source, /titleOf\(decision, id, t\.message\)/);
  const title = decisionTitleText({ title: "fu-1: the run could not read some items", titleMsg: { key: "kit.decision.followUpMissing.title.unread", vars: { id: "fu-1" } } }, t.message);
  assert.equal(title, "fu-1: the run could not read some items");
  assert.equal(decisionTitleText({ title: "x" }, t.message), "x");
});

test("Missing permissions require the panel ID and never use a generic answer", () => {
  const d = { id: "d-1", at: "now", kind: "follow-up-missing", ref: null };
  for (const followUp of [undefined, "--allow", "fu-1"]) {
    const parsed = decisionSchema.parse({ ...d, context: { followUp } });
    assert.equal(parsed.context?.followUp, followUp === "fu-1" ? followUp : undefined);
  }
  const source = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  assert.match(source, /kind === "follow-up-missing"[\s\S]*<FollowUpMissingCard[\s\S]*<DecisionCard/);
});

test("either saved feed locks answers until both feeds are fresh", () => {
  const button = readFileSync(new URL("../client/CardDiscussButton.tsx", import.meta.url), "utf8");
  assert.match(button, /if \(p.locked\) return;\s*p\.clearDiscussError\(cardKey\);/);
  assert.equal(actionsLocked({ stale: true, inboxStale: true }), true);
  assert.equal(actionsLocked({ stale: false, inboxStale: true }), true);
  assert.equal(actionsLocked({ stale: true, inboxStale: false }), true);
  assert.equal(actionsLocked({ stale: false, inboxStale: false }), false);
});

const counts = (over: Partial<typeof NO_COUNTS>) => ({ ...NO_COUNTS, ...over });

test("needsFilter: All leads with the total, then one chip per category above 0, in the order PRs, Questions, Approvals, Runs", () => {
  const f = needsFilter(counts({ run: 1, question: 2, pr: 3 }), "all");
  assert.deepEqual(f.chips.map((c) => [c.key, t(c.labelKey), c.count]), [["all", "All", 6], ["pr", "PRs", 3], ["question", "Questions", 2], ["run", "Runs", 1]]);
  assert.equal(f.active, "all");
});

test("needsFilter: no row when one category or none has items, and All is active then", () => {
  assert.deepEqual(needsFilter(counts({ question: 4 }), "question"), { chips: [], active: "all" });
  assert.deepEqual(needsFilter(NO_COUNTS, "pr"), { chips: [], active: "all" });
});

test("needsFilter: a selected category keeps its place while it has items, and goes back to All at 0", () => {
  assert.equal(needsFilter(counts({ question: 1, approval: 2 }), "approval").active, "approval");
  assert.equal(needsFilter(counts({ question: 1, pr: 2 }), "approval").active, "all");
});

test("filterNeeds keeps the server order and filters by the server category only", () => {
  const items = [{ k: 1, c: "pr" }, { k: 2, c: "question" }, { k: 3, c: "pr" }] as const;
  assert.deepEqual(filterNeeds(items, "pr", (i) => i.c).map((i) => i.k), [1, 3]);
  assert.deepEqual(filterNeeds(items, "all", (i) => i.c).map((i) => i.k), [1, 2, 3]);
});

test("needsPrKeys: the PR and merge-hold items of Needs you, by repository, and no question, approval or run card (AC-7)", () => {
  const model = classifyForYou({
    decisions: [{ id: "d1", kind: "ask", question: "q", ref: { pr: 9 } }],
    prs: [
      { repo: "O/R", pr: 7, title: "t", headSha: "aaa", isDraft: false, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", issues: [] },
      { repo: "O/R", pr: 8, title: "t", headSha: "bbb", isDraft: false, states: ["Working"], managed: true, checks: "pending", verdict: "none", issues: [] },
    ],
    mergeQueue: { prs: [], holds: [{ pr: 5, head: "ccc", stage: "refused", why: "w", needsYou: true }] },
  } as never).needsYou as ForYou["needsYou"];
  const keys = needsPrKeys([{ repo: "O/R", needsYou: model }, { repo: "o/other", needsYou: null }]);
  assert.deepEqual([...keys].sort(), [prKey("o/r", 5), prKey("o/r", 7)]);
  assert.ok(!keys.has(prKey("o/r", 8)), "an In flight PR stays in the list sections");
  assert.ok(!keys.has(prKey("o/r", 9)), "a question that names a PR does not take the PR out of the list");
});

test("dropNeeds takes items out and counts the categories and the total again; nothing to drop keeps the model", () => {
  const model = classifyForYou({
    permissions: [{ run: "r1", request: "q1", kind: "question" }, { run: "r1", request: "a1", rule: "Bash(x)" }],
    prs: [{ repo: "O/R", pr: 7, title: "t", headSha: "aaa", isDraft: false, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", issues: [] }],
  } as never).needsYou as ForYou["needsYou"];
  assert.equal(model.total, 3);
  const out = dropNeeds(model, (it) => it.kind === "pr" && it.pr === 7);
  assert.equal(out.total, 2);
  assert.deepEqual(out.counts, { pr: 0, question: 1, approval: 1, run: 0, followUp: 0 });
  assert.equal(dropNeeds(model, () => false), model);
});

const handledRow = { key: "permission:r1:a9", kind: "permission", category: "approval", title: "Allow x", summary: "ran x", ref: null, pr: null, head: null, at: "2026-12-25T00:00:00Z", supervisorStatus: { state: "handled", note: "allowed once", at: null } } as const;

test("dropNeeds keeps the handled rows of the model and counts only the active items", () => {
  const base = classifyForYou({ permissions: [{ run: "r1", request: "a1", rule: "Bash(x)" }] } as never).needsYou as ForYou["needsYou"];
  const model: ForYou["needsYou"] = { ...base, handled: [handledRow] };
  const out = dropNeeds(model, () => true);
  assert.equal(out.total, 0);
  assert.deepEqual(out.handled, [handledRow]);
});

test("SUPERVISOR_STATUS_TAG: five states with the spec label, icon and color token; only Escalated and Failed are emphasised", () => {
  const rows = Object.entries(SUPERVISOR_STATUS_TAG).map(([state, tag]) => [state, t(tag.labelKey), tag.icon, tag.tone, tag.emphasis]);
  assert.deepEqual(rows, [
    ["pending", "Pending", "Clock", "foreground", false],
    ["out-of-scope", "Out of scope", "Minus", "foregroundMuted", false],
    ["handled", "Handled", "CircleCheck", "statusSuccess", false],
    ["escalated", "Escalated", "TriangleAlert", "statusWarning", true],
    ["failed", "Failed", "CircleX", "statusDanger", true],
  ]);
});

test("supervisorTagLabel names the state, then the note when there is one", () => {
  assert.equal(supervisorTagLabel({ state: "escalated", note: null, at: null }, t), "Supervisor: Escalated");
  assert.equal(supervisorTagLabel({ state: "failed", note: "answer refused", at: null }, t), "Supervisor: Failed. answer refused");
});

test("handledMeta shows the note one time (#2481)", () => {
  const status = (note: string | null) => ({ state: "handled" as const, note, at: null });
  // AC-1: "<option label>: <note>" with the same note in the status.
  assert.deepEqual(handledMeta("Park it: X", true, status("X"), t), ["Park it: X"]);
  // AC-2: no note, so the summary and the note are both the option label.
  assert.deepEqual(handledMeta("Park it", true, status("Park it"), t), ["Park it"]);
  // No title: the summary is the title and the meta line shows no summary, nor a note the title already holds.
  assert.deepEqual(handledMeta("Park it: X", false, status("X"), t), []);
  // AC-3: a different note shows next to the summary.
  assert.deepEqual(handledMeta("allowed once", true, status("read-only command"), t), ["allowed once", "read-only command"]);
  // A short note inside an unrelated summary is not hidden.
  assert.deepEqual(handledMeta("Park it: waits", true, status("it"), t), ["Park it: waits", "it"]);
  assert.deepEqual(handledMeta("allowed once", true, undefined, t), ["allowed once"]);
});

test("AC-6/AC-7 (#2404): the note and the tag label use the localized noteMsg, with note as the fallback", () => {
  const status = {
    state: "escalated" as const,
    note: "The supervisor did not approve: stale proof. Review this PR.",
    noteMsg: { key: "kit.forYou.supervisor.skipped", vars: { reason: "stale proof" } },
    at: null,
  };
  assert.equal(supervisorNoteText(status, t), status.note, "English renders the catalog message");
  assert.equal(supervisorTagLabel(status, t), `Supervisor: Escalated. ${status.note}`);
  const zh = createI18n(CATALOGS);
  zh.setLanguage("zh-CN");
  assert.equal(supervisorNoteText(status, zh.t), "监督者没有批准：stale proof。请审阅这个 PR。");
  assert.match(supervisorTagLabel(status, zh.t), /请审阅这个 PR/);
  assert.equal(supervisorNoteText({ state: "escalated", note: "plain", at: null }, zh.t), "plain", "no noteMsg: the note as sent");
  assert.equal(supervisorNoteText({ state: "pending", note: null, at: null }, t), null);
});

test("showLegacySupervisorNote hides the older note only when the status already shows it", () => {
  const status = { state: "escalated", note: "needs a human", at: null } as const;
  assert.equal(showLegacySupervisorNote("needs a human", status), false);
  assert.equal(showLegacySupervisorNote("another note", status), true);
  assert.equal(showLegacySupervisorNote("needs a human", undefined), true);
  assert.equal(showLegacySupervisorNote(undefined, status), false);
});

test("hideNoteForMark hides the status note only when a visible mark shows the same reason", () => {
  assert.equal(hideNoteForMark("same", { why: "same" }), true);
  assert.equal(hideNoteForMark("same", { why: "other" }), false);
  assert.equal(hideNoteForMark("same", null), false, "a close-option recommendation has no mark");
  assert.equal(hideNoteForMark(null, { why: null }), false);
});

test("the status tag drops a note that the mark shows, and keeps a distinct note", () => {
  // The card passes the status with note null to the tag when the mark shows the reason, so the accessible name has no second copy.
  const status = { state: "escalated" as const, note: "one store removes the drift risk", at: null };
  const mark = { why: "one store removes the drift risk" };
  const shown = (s: typeof status, m: { why: string } | null) => (hideNoteForMark(s.note, m) ? { ...s, note: null } : s);
  assert.equal(supervisorTagLabel(shown(status, mark), t), "Supervisor: Escalated");
  assert.equal(supervisorTagLabel(shown({ ...status, note: "answer refused" }, mark), t), "Supervisor: Escalated. answer refused", "a distinct failure note stays");
  assert.equal(supervisorTagLabel(shown(status, null), t), "Supervisor: Escalated. one store removes the drift risk", "no mark: the note stays");
});

// Reviewer finding 3: the classifier counts an ask as a question with the engine's own test (isQuestionAsk in
// workflow/lib/engine/answer-target.mjs), so an older ask that carries only `rule: "question"` is tagged Question.
test("an older ask with only rule question is a Question, as the engine counts it", () => {
  const ask = { run: "r1", request: "q1", rule: "question", subject: "Which one?" };
  const model = classifyForYou({ permissions: [ask] } as never).needsYou as ForYou["needsYou"];
  assert.equal(model.items[0].category, "question");
  assert.deepEqual(model.counts, { pr: 0, question: 1, approval: 0, run: 0, followUp: 0 });
});

// Reviewer finding 2: a PR approved at its head stays out of Needs you while the engine hold still asks for approval.
test("a PR approved at its head is not a review card while its hold still says awaiting-approval or stale-approval", () => {
  const pr = { repo: "O/R", pr: 7, title: "t", headSha: "aaa", isDraft: false, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", issues: [] };
  for (const stage of ["awaiting-approval", "stale-approval"]) {
    const holds = [{ pr: 7, head: "aaa", stage, why: "w", needsYou: false }];
    const approved = classifyForYou({ prs: [{ ...pr, approved: true }], mergeQueue: { prs: [], holds } } as never).needsYou as ForYou["needsYou"];
    assert.equal(approved.total, 0, stage);
    const notYet = classifyForYou({ prs: [{ ...pr, approved: false }], mergeQueue: { prs: [], holds } } as never).needsYou as ForYou["needsYou"];
    assert.deepEqual(notYet.items.map((it) => it.key), ["pr:7"], stage);
  }
});

// Reviewer finding 1: a PR the user just acted on leaves Needs you until the PR list shows the act or the act is refused.
test("actedPrs names the PRs of one repository with a live PR act; a refusal or the server showing the act ends it", () => {
  const a = createApplied();
  const pr = { repo: "O/R", number: 7, column: "review", draft: false, headSha: "aaa" };
  a.prAct(pr as never, { kind: "approve", headSha: "aaa" }, 1000);
  a.prAct({ ...pr, repo: "o/other", number: 8 } as never, { kind: "approve", headSha: "aaa" }, 1000);
  assert.deepEqual([...a.actedPrs("o/r", 2000)], [[7, "approve"]], "each PR with the kind of its newest act");
  assert.deepEqual([...a.actedPrs("o/r", 1000 + APPLIED_TTL_MS)], [], "an expired act no longer counts");
  a.settlePrs({ prs: [{ ...pr, column: "merge" } as never], repos: ["O/R"] }, 2000);
  assert.deepEqual([...a.actedPrs("o/r", 2000)], [], "the server shows the merge column");
  const b = createApplied();
  b.drop(b.prAct(pr as never, { kind: "approve", headSha: "aaa" }, 1000));
  assert.deepEqual([...b.actedPrs("o/r", 2000)], [], "a refused act");
});

test("sumCounts adds the models of several repositories; every category has a tag", () => {
  assert.deepEqual(sumCounts([counts({ pr: 1, run: 2 }), counts({ pr: 3, approval: 1 })]), { pr: 4, question: 0, approval: 1, run: 2, followUp: 0 });
  assert.deepEqual(sumCounts([]), NO_COUNTS);
  assert.deepEqual(Object.values(CATEGORY_TAG).map((key) => t(key)), ["PR", "Question", "Approval", "Run", "Follow-up"]);
});

test("a card keeps its draft and focus when the language changes: no React key or answer index holds a translated string", () => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /key=\{`[^`]*\$\{t\(/, "a React key must not call t()");
  assert.match(src, /const input = \(labelKey: MessageKey,/);
  assert.match(src, /key=\{`\$\{key\}:\$\{labelKey\}`\}/);
  assert.match(src, /question: q\.subject \|\| FALLBACK_QUESTION,/);
});

test("a fetch permission card names the domain on Always allow, in English and Chinese; other cards keep the plain label", () => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  assert.match(src, /\/\^fetch \(\\S\+\)\$\/\.exec\(pattern \?\? ""\)\?\.\[1\];/);
  assert.match(src, /domain \? t\("needsYou\.permission\.alwaysAllowDomain", \{ domain \}\) : t\("needsYou\.permission\.alwaysAllow"\)/);
  assert.match(src, /: alwaysLabel\(t, q\.pattern\)\}/);
  assert.equal(t("needsYou.permission.alwaysAllowDomain", { domain: "nodejs.org" }), "Always allow nodejs.org");
  assert.equal(t("needsYou.permission.alwaysAllow"), "Always allow");
  // The zh-CN part is not a registered catalog yet: read its messages directly.
  assert.equal(forYouZhCN["needsYou.permission.alwaysAllowDomain"], "始终允许 {domain}");
  assert.equal(forYouZhCN["needsYou.permission.alwaysAllow"], "始终允许");
});

test("the entry editor starts at what Always allow saves, and every role choice is the run's role or all roles", () => {
  assert.deepEqual(entryFormOf({ pattern: "npm pack *", role: "implementer" }), { pattern: "npm pack *", decision: "allow", role: "implementer", scope: "local" });
  assert.deepEqual(entryRoles("implementer"), ["implementer", "*"]);
  assert.deepEqual(entryRoles("*"), ["*"]);
});

test("choosing all roles moves a repository scope back to local, because the engine refuses that pair", () => {
  const form = patchEntryForm(entryFormOf({ pattern: "npm *", role: "implementer" }), { scope: "repo" });
  assert.equal(form.scope, "repo");
  assert.equal(patchEntryForm(form, { role: "*" }).scope, "local");
  assert.equal(patchEntryForm(form, { decision: "deny" }).scope, "repo");
});

test("Save needs a pattern and an answer for the current fields that says the pattern covers the request (AC-4)", () => {
  const form = entryFormOf({ pattern: "npm pack *", role: "implementer" });
  const key = entryMatchKey(form);
  assert.equal(entrySaveReady(form, null), false, "count still loading");
  assert.equal(entrySaveReady(form, { key, count: 2, coversRequest: true }), true);
  assert.equal(entrySaveReady(form, { key, count: 2, coversRequest: false }), false, "pattern does not cover the request");
  assert.equal(entrySaveReady(form, { key, count: 2, coversRequest: null }), false, "no run and request to judge");
  assert.equal(entrySaveReady(form, { key, error: "boom" }), false, "failed read");
  // A late answer for an older pattern does not enable Save for the current one.
  const edited = patchEntryForm(form, { pattern: "npm view *" });
  assert.equal(entrySaveReady(edited, { key, count: 2, coversRequest: true }), false);
  assert.equal(entrySaveReady({ ...form, pattern: "  " }, { key: entryMatchKey({ ...form, pattern: "  " }), count: 0, coversRequest: true }), false, "empty pattern");
  // The scope does not change the count, so it does not change the key.
  assert.equal(entryMatchKey(patchEntryForm(form, { scope: "repo" })), key);
});

test("Save sends all four fields with the pattern trimmed; Always allow sends none and keeps its confirmation (AC-1, AC-2)", () => {
  assert.deepEqual(entryRespondFields({ pattern: " npm pack * ", decision: "ask", role: "*", scope: "local" }), { pattern: "npm pack *", decision: "ask", role: "*", scope: "local" });
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  assert.match(src, /p\.respond\(\{ repo, run: q\.run, request: q\.request, answer: "always" \}\), t\("needsYou\.permission\.allowedInAll"/);
  assert.match(src, /if \(confirm\.press\(key\) !== "confirm"\) return;/);
  // Save gives no fixed success text, so the toast shows the engine's line, which says when a user ask held the answer.
  assert.match(src, /answer: "always", \.\.\.entryRespondFields\(form\) \}\)\)\.then\(/);
});

test("the entry editor strings exist in English and Chinese, terse and without placeholders the other side lacks (AC-5)", () => {
  for (const k of ["editEntry", "editEntryA11y", "entrySave", "entryCounting", "entryCount", "entryCountFailed", "entryNoCover"] as const) {
    const key = `needsYou.permission.${k}` as const;
    const en = t(key, { pattern: "p", count: 3, error: "e" });
    assert.ok(en && en !== key, key);
    assert.ok(forYouZhCN[key], `zh-CN ${key}`);
    assert.ok(en.length <= 40, `${key} stays short`);
  }
  assert.equal(t("needsYou.permission.entryCount", { count: 3 }), "3 in 7 days");
});

test("rule-gap card: the field is prefilled, Allow sends the trimmed pattern, Ignore and other cards send none", () => {
  const gap = { kind: "rule-gap", context: { pattern: "uv run pytest *" } };
  // Prefill, and a draft kept for the same proposal; a draft for an older proposal is dropped.
  assert.equal(ruleGapDraft(gap, undefined), "uv run pytest *");
  assert.equal(ruleGapDraft(gap, { base: "uv run pytest *", text: "uv run pytest tests/*" }), "uv run pytest tests/*");
  assert.equal(ruleGapDraft(gap, { base: "old *", text: "edited" }), "uv run pytest *");
  // Allow: trimmed edited pattern; a blank draft turns Allow off.
  assert.deepEqual(ruleGapDecideInput(gap, "allow", "  uv run pytest tests/*  "), { option: "allow", pattern: "uv run pytest tests/*" });
  assert.equal(ruleGapDecideInput(gap, "allow", "   "), null);
  // An unedited draft (also with spaces around it) sends no pattern: the engine applies the pattern of the card, which it
  // would refuse as an edit for a shape such as `npx tsc`.
  assert.deepEqual(ruleGapDecideInput(gap, "allow", "uv run pytest *"), { option: "allow" });
  assert.deepEqual(ruleGapDecideInput(gap, "allow", " uv run pytest * "), { option: "allow" });
  // Ignore sends no pattern, even with a blank draft.
  assert.deepEqual(ruleGapDecideInput(gap, "ignore", ""), { option: "ignore" });
  // Another kind of card never sends a pattern.
  assert.deepEqual(ruleGapDecideInput({ kind: "ask" }, "allow", "x *"), { option: "allow" });
  assert.deepEqual(ruleGapDecideInput({ kind: "stalled" }, "retry", ""), { option: "retry" });
});

test("rule-gap card: the pattern field has labels in both catalogs", () => {
  assert.equal(t("needsYou.decision.patternFor", { id: "d-9" }), "Pattern to allow for d-9");
  assert.equal(t("needsYou.decision.patternCount", { count: 3 }), "Seen 3 times");
  assert.ok(forYouZhCN["needsYou.decision.patternFor"] && forYouZhCN["needsYou.decision.pattern"] && forYouZhCN["needsYou.decision.patternCount"]);
});

// A pending or handled supervisor card stays in the list and adds no count.
const supItem = (key: string, category: string, state?: string) => ({ key, category, ...(state ? { supervisorStatus: { state } } : {}) });

test("countNeedsYou: only escalated, failed, out-of-scope and no-status cards count; the total is the sum of the counts", () => {
  const items = [supItem("a", "pr", "pending"), supItem("b", "pr", "handled"), supItem("c", "pr", "escalated"), supItem("d", "question", "failed"), supItem("e", "run", "out-of-scope"), supItem("f", "approval")];
  const { counts, total } = countNeedsYou(items as never);
  assert.deepEqual(counts, { pr: 1, question: 1, approval: 1, run: 1, followUp: 0 });
  assert.equal(total, 4);
  assert.deepEqual(countNeedsYou(items as never), { counts, total }, "the same input gives the same counts");
  assert.equal(countNeedsYou(items.filter((i) => i.supervisorStatus?.state !== "pending" && i.supervisorStatus?.state !== "handled") as never).total, 4, "idle and copilot: every card counts");
});

test("countNeedsYou: a pending card that turns escalated, failed or out-of-scope adds one to its category and the total", () => {
  const base = countNeedsYou([supItem("a", "pr", "pending")] as never);
  assert.equal(base.total, 0);
  for (const state of ["escalated", "failed", "out-of-scope"]) {
    const next = countNeedsYou([supItem("a", "pr", state)] as never);
    assert.equal(next.counts.pr, base.counts.pr + 1, state);
    assert.equal(next.total, base.total + 1, state);
  }
});

test("dropNeeds: a pending card keeps its place and adds no count; dropping a counted card lowers the total by one, dropping a pending one by none", () => {
  const items = [supItem("a", "pr", "pending"), supItem("b", "pr", "escalated"), supItem("c", "question", "pending")];
  const model = { items, handled: [], ...countNeedsYou(items as never) } as unknown as ForYou["needsYou"];
  assert.equal(model.total, 1);
  assert.equal(dropNeeds(model, (it) => it.key === "b").total, 0);
  const dropPending = dropNeeds(model, (it) => it.key === "a");
  assert.equal(dropPending.total, 1);
  assert.equal(dropPending.items.length, 2);
  const onlyPending = dropNeeds(model, (it) => it.key === "b");
  assert.equal(onlyPending.items.length, 2, "a list with only pending cards still shows them");
  assert.deepEqual(needsFilter({ ...NO_COUNTS, ...onlyPending.counts }, "pr"), { chips: [], active: "all" }, "no counted category: no row, All is active");
});

test("the Question card title is the actor alone; the Question tag says the rest",() => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  const card = src.match(/function QuestionCard[\s\S]*?\n\}\n/);
  assert.ok(card, "QuestionCard exists");
  assert.match(card[0], /title=\{p\.strong\(who\)\}/);
  assert.doesNotMatch(src, /needsYou\.question\.asks|needsYou\.decision\.asks/);
  assert.match(src, /if \(d\.kind === "ask"\) return refLabel \? `\$\{refLabel\} · \$\{worker\}` : actorText\(undefined, worker\);/);
  assert.ok(CATALOGS.every((catalog) => !("needsYou.decision.asks" in catalog)));
  assert.ok(CATALOGS.every((catalog) => !("needsYou.question.asks" in catalog)));
  assert.equal((forYouZhCN as Record<string, string>)["needsYou.question.asks"], undefined);
  assert.equal(t("needsYou.intake.asks", { who: "#73 planner" }), "#73 planner asks to file an issue");
});

test("CardActions puts trailing controls right in fixed order, PermissionCard puts Deny last, QuestionCard uses ChoiceBubbles, and maintainerOnly moves to iconLabel", () => {
  const needs = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  const panelKit = readFileSync(new URL("../client/panel-kit.tsx", import.meta.url), "utf8");
  const discuss = readFileSync(new URL("../client/CardDiscussButton.tsx", import.meta.url), "utf8");
  // CardActions trailing group order: details, chat, discuss with marginLeft auto.
  assert.match(needs, /export function CardActions[\s\S]*?marginLeft: "auto"[\s\S]*?\{details\}\s*\{chat\}\s*\{discuss\}/);
  // CardDiscussButton no longer carries pushRight.
  assert.doesNotMatch(discuss, /pushRight/);
  // PermissionCard puts Allow once, Always allow, EditEntryButton, and Deny last.
  const perm = needs.match(/function PermissionCard[\s\S]*?\n\}\n/);
  assert.ok(perm, "PermissionCard exists");
  assert.ok(perm[0].indexOf("needsYou.permission.allowOnce") < perm[0].indexOf("needsYou.permission.deny"), "Allow once precedes Deny");
  assert.ok(perm[0].indexOf("<EditEntryButton") < perm[0].indexOf("needsYou.permission.deny"), "Edit precedes Deny");
  // QuestionCard uses ChoiceBubbles and CardActions.
  const qCard = needs.match(/function QuestionCard[\s\S]*?\n\}\n/);
  assert.ok(qCard, "QuestionCard exists");
  assert.match(qCard[0], /accessibilityRole=\{item\.multiSelect \? undefined : "radiogroup"\}/);
  assert.match(qCard[0], /questionOptionA11y\(/);
  assert.match(qCard[0], /<ChoiceBubbles[\s\S]*?multiSelect=\{item\.multiSelect\}/);
  assert.match(qCard[0], /<CardActions[\s\S]*?discuss=\{discussTrail\(p, <CardDiscussButton/);
  // MergeHoldCard, PrCard, FollowUpCard put primary button before CardDiscussButton in right slot.
  for (const fn of ["MergeHoldCard", "PrCard", "FollowUpCard"]) {
    const block = needs.match(new RegExp(`function ${fn}[\\s\\S]*?\\n\\}\\n`));
    assert.ok(block, `${fn} exists`);
    assert.match(block[0], /right=\{<>\{(?:open|review)\}\{discussTrail\(p, <View style=\{\{ marginLeft: "auto" \}\}><CardDiscussButton/);
  }
  // Maintainer only is on Row iconLabel, not in the DecisionCard meta line.
  const dec = needs.match(/export function DecisionCard[\s\S]*?\n\}\n/);
  assert.ok(dec, "DecisionCard exists");
  assert.match(dec[0], /iconLabel=\{d\.maintainerOnly \? t\("needsYou\.decision\.maintainerOnly"\) : undefined\}/);
  assert.match(dec[0], /meta=\{p\.tagged\(ago\(d\.at, p\.now, t\)\)\}/);
  assert.match(panelKit, /function RowIcon[\s\S]*?accessibilityLabel=\{label\}/);
  assert.match(panelKit, /title: label/);
});

test("Tier 2: a PR row shows no category tag, every other category does", () => {
  assert.equal(showsCategoryTag("pr"), false);
  for (const category of ["question", "approval", "run", "followUp"] as const) assert.equal(showsCategoryTag(category), true, category);
});

test("A handled PR row shows Approved, no Awaiting approval reason and a quiet Open; other states keep Review", () => {
  const handled = { state: "handled" } as SupervisorCardStatus;
  const pending = { state: "pending" } as SupervisorCardStatus;
  assert.equal(prRowApproved(handled), true);
  assert.equal(prRowApproved(pending), false);
  assert.equal(prRowApproved(undefined), false);
  const it = { reason: "Awaiting approval", code: "awaiting-approval" };
  assert.equal(prRowReason(it, handled), "");
  assert.equal(prRowReason(it, pending), "Awaiting approval");
  assert.equal(prRowReason({ reason: "Approved an older commit", code: "stale-approval" }, handled), "", "a stale approval also waits for approval");
  assert.equal(prRowReason({ reason: "Checks failed", code: "checks-failed" }, handled), "Checks failed", "another reason stays");
  assert.equal(t("supervisor.status.approved"), "Approved");
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  const card = src.match(/function PrCard[\s\S]*?\n\}\n/);
  assert.ok(card, "PrCard exists");
  assert.match(card[0], /approved\s*\?\s*<Btn kind="quiet" label=\{t\("common\.open"\)\}/);
  assert.doesNotMatch(src.match(/function (?:PrCard|MergeHoldCard)[\s\S]*?\n\}\n/g)!.join(""), /holdTitle\(e, t\)|PR #/);
});

test("Escalated and Failed keep the accent bar and the border; the status tag outweighs the category tag", () => {
  assert.equal(SUPERVISOR_STATUS_TAG.escalated.emphasis, true);
  assert.equal(SUPERVISOR_STATUS_TAG.failed.emphasis, true);
  assert.equal(SUPERVISOR_STATUS_TAG.handled.emphasis, false);
  const status = readFileSync(new URL("../client/SupervisorStatus.tsx", import.meta.url), "utf8");
  assert.match(status, /fontWeight: "600"/);
  assert.match(status, /accentColor: look\.emphasis/);
  const kit = readFileSync(new URL("../client/panel-kit.tsx", import.meta.url), "utf8");
  assert.ok(kit.indexOf("{statusTag}") < kit.indexOf("{tag ?"), "tier 1 comes before tier 2");
  assert.match(kit, /fontWeight: "400", color: tagColor/);
});

test("The accessible label of an approved PR tag names one state: Approved", () => {
  const status = { state: "handled", note: "The supervisor approved this PR." } as SupervisorCardStatus;
  assert.equal(supervisorTagLabel(status, t, true), "Supervisor: Approved. The supervisor approved this PR.");
  assert.equal(supervisorTagLabel(status, t), "Supervisor: Handled. The supervisor approved this PR.");
  const zhI18n = createI18n(CATALOGS);
  zhI18n.setLanguage("zh-CN");
  const zh = zhI18n.t;
  assert.equal(supervisorTagLabel(status, zh, true), "监督者：已批准。The supervisor approved this PR.");
});
