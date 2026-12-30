// hasCurrentPlan (server/logic.ts): when a snapshot issue holds a plan the engine still counts, the Planned chip's rule.
// It follows planState in workflow/lib/plan.mjs; the last test checks the two agree on the same issues.
import assert from "node:assert/strict";
import test from "node:test";
import { hasCurrentPlan, type PlanIssue } from "../server/logic.ts";

// The engine is plain JavaScript with no declarations: its modules come in as `any`.
const load = async (file: string) => import(file);
const { planBlock, planState } = await load("../workflow/lib/plan.mjs");

const REPO = "acme/widgets";
const config = { maintainers: ["boss", "@owner"], appSlug: "apm-bot", labels: [{ name: "Size:S", group: "size", description: "" }, { name: "Size:M", group: "size", description: "" }, { name: "Size:L", group: "size", description: "" }] } as never;
const PLAN = { v: 1, size: "M", ac: ["AC-1 it works"], nonGoals: [], paths: ["a.ts"], review: { reviewers: [], why: "small" } };
const body = (plan: object = PLAN) => `<!-- apm:report -->\n<!-- apm:plan -->\nPlan\n\n${planBlock(plan)}\n`;
const item = (at: string, over: object = {}) => ({ body: "hello", at, login: "boss", bot: false, ...over });
const bot = (at: string, plan: object = PLAN) => item(at, { body: body(plan), login: "apm-bot[bot]", bot: true });
const issue = (over: Partial<PlanIssue> = {}): PlanIssue => ({ number: 5, labels: [{ name: "Ready" }], items: [bot("2026-12-01T10:00:00Z")], complete: true, ...over });
const yes = (i: PlanIssue) => hasCurrentPlan(i, config, REPO);

test("a plan from the App's bot or a maintainer counts, from none other", () => {
  assert.equal(yes(issue()), true);
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: body(), login: "Acme" })] })), true); // @owner
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: body(), login: "stranger" })] })), false);
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: body(), login: "other[bot]", bot: true })] })), false);
  // The App's login without the bot flag is a person with that name.
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: body(), login: "apm-bot[bot]", bot: false })] })), false);
  assert.equal(yes(issue({ items: [] })), false);
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: "no marker\n\n" + planBlock(PLAN), login: "boss" })] })), false);
});

test("an invalid plan block gives no Planned", () => {
  for (const bad of [{ ...PLAN, v: 2 }, { ...PLAN, size: "XL" }, { ...PLAN, ac: [] }, { ...PLAN, paths: [] }, { ...PLAN, nonGoals: "none" }, { ...PLAN, extra: 1 },
    { ...PLAN, review: undefined }, { ...PLAN, children: [] }, { ...PLAN, size: "L" }, { ...PLAN, review: { reviewers: [{ focus: "x" }], why: "w" } }]) {
    assert.equal(yes(issue({ items: [bot("2026-12-01T10:00:00Z", bad)] })), false, JSON.stringify(bad));
  }
  assert.equal(yes(issue({ items: [item("2026-12-01T10:00:00Z", { body: "<!-- apm:plan -->\n```apm-plan\n{oops\n```", login: "boss" })] })), false);
  const split = { ...PLAN, size: "L", children: [{ key: "A" }, { key: "B" }] };
  assert.equal(yes(issue({ items: [bot("2026-12-01T10:00:00Z", split)], labels: [{ name: "Size:L" }] })), true);
});

test("a later maintainer comment, stage-accepted record or body edit makes the plan stale; agent text and bots do not", () => {
  const plan = bot("2026-12-01T10:00:00Z");
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z")] })), false);
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { body: "  " })] })), true);
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { login: "stranger" })] })), true);
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { body: "<!-- apm:note -->\nagent text", login: "boss" })] })), true);
  // Under `identity: human` an agent writes under the maintainer's login with a `[provider]` prefix: not the maintainer's words.
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { body: "  [Claude] Revised the draft", login: "boss" })] })), true);
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { body: "[unknown] hello", login: "boss" })] })), false);
  assert.equal(yes(issue({ items: [plan, item("2026-12-01T11:00:00Z", { body: "<!-- apm:stage-accepted -->", login: "apm-bot[bot]", bot: true })] })), false);
  assert.equal(yes(issue({ items: [item("2026-12-01T09:00:00Z"), plan] })), true); // older comment
  assert.equal(yes(issue({ lastEditedAt: "2026-12-01T11:00:00Z", editor: "boss" })), false);
  assert.equal(yes(issue({ lastEditedAt: "2026-12-01T11:00:00Z", editor: null })), false);
  assert.equal(yes(issue({ lastEditedAt: "2026-12-01T11:00:00Z", editor: "apm-bot[bot]", editorBot: true })), false);
  assert.equal(yes(issue({ lastEditedAt: "2026-12-01T11:00:00Z", editor: "stranger" })), true);
  assert.equal(yes(issue({ lastEditedAt: "2026-12-01T09:00:00Z", editor: "boss" })), true); // before the plan
  // A split plan's tracker body is the engine's to edit: its own edit keeps the plan.
  const split = { ...PLAN, size: "L", children: [{ key: "A" }, { key: "B" }] };
  assert.equal(yes(issue({ items: [bot("2026-12-01T10:00:00Z", split)], labels: [{ name: "Size:L" }], lastEditedAt: "2026-12-01T11:00:00Z", editor: "apm-bot[bot]", editorBot: true })), true);
});

test("a size label that differs from the plan's, or a comment list the snapshot cut short, gives no Planned", () => {
  assert.equal(yes(issue({ labels: [{ name: "Size:M" }] })), true);
  assert.equal(yes(issue({ labels: [{ name: "Size:S" }] })), false);
  assert.equal(yes(issue({ complete: false })), false);
});

test("hasCurrentPlan and planState agree on the same issues", () => {
  const plan = bot("2026-12-01T10:00:00Z");
  const full = { ...(config as object), identity: "app", maintainers: ["boss", "acme"] };
  const cases: PlanIssue[] = [issue(), issue({ items: [plan, item("2026-12-01T11:00:00Z")] }), issue({ items: [bot("2026-12-01T10:00:00Z", { ...PLAN, v: 2 })] }),
    issue({ labels: [{ name: "Size:S" }] }), issue({ lastEditedAt: "2026-12-01T11:00:00Z", editor: "boss" }), issue({ items: [] }),
    issue({ items: [bot("2026-12-01T10:00:00Z", { ...PLAN, browser: true })] }), issue({ items: [bot("2026-12-01T10:00:00Z", { ...PLAN, browser: "yes" })] })];
  for (const c of cases) assert.equal(yes(c), planState({ ...c, created_at: "2026-12-01T09:00:00Z" }, full).ok, JSON.stringify(c));
});
