import assert from "node:assert/strict";
import test from "node:test";
import {
  agyEffortProblem, blockedReply, branchFor, commandPassesEffort, defaultDepthProblem, describeSize, DISPATCH_ROLES, effortForIssue, effortFromModel, modelChoice, sizeChoice, tierDepth, isAgentItem, issueFromBranch, marker, MODEL_ROLES, modelFor, modelForRole, resolveTier, parseRetryAt, isBlockerNote, pickIssue, phaseOf, REQUIRED_STATES, resumeSignal, STATES, stateAfter, tickChecklist, userSignal,
} from "../workflow/lib/protocol.mjs";

const opts = { maintainers: ["alice"], agents: ["claude", "codex"] };
const c = (at, body, login = "alice", extra = {}) => ({ at: `2026-12-01T00:00:${String(at).padStart(2, "0")}Z`, body, login, bot: false, ...extra });

test("markers: one definition, apm namespace", () => {
  assert.equal(marker("blocked"), "<!-- apm:blocked -->");
  assert.equal(marker("needs-user"), "<!-- apm:needs-user -->");
});

test("agent comments: bots, any tool marker, provider prefixes; a maintainer's plain text is not", () => {
  assert.ok(isAgentItem({ body: "x", bot: true }, opts.agents));
  assert.ok(isAgentItem({ body: "<!-- apm:note -->\nverdict" }, opts.agents));
  assert.ok(isAgentItem({ body: "<!-- ops:report -->\nfrom the repo's own tool" }, opts.agents));
  assert.ok(isAgentItem({ body: "  [Claude] done" }, opts.agents));
  assert.ok(!isAgentItem({ body: "[WIP] my own note" }, opts.agents));
  assert.ok(!isAgentItem({ body: "looks good <!-- apm:plan --> later" }, opts.agents));
});

test("signals: only maintainers count; strangers, bots and agents never do", () => {
  const base = [c(1, `${marker("awaiting-approval")}\n[claude] ready`)];
  assert.equal(userSignal([...base, c(2, "please change X", "stranger")], opts), null);
  assert.equal(userSignal([...base, c(2, "approve", "bot-app", { bot: true, approved: true })], opts), null);
  assert.equal(userSignal([...base, c(2, "[claude] fixed")], opts), null);
  assert.deepEqual(userSignal([...base, c(2, "please change X")], opts), { action: "revise", at: c(2).at });
});

test("signals: only input after the newest phase marker; note markers do not move the line", () => {
  const items = [c(1, "old feedback"), c(2, `${marker("awaiting-approval")}\nready`), c(3, "", "alice", { approved: true }), c(4, `${marker("note")}\nverdict: pass`)];
  assert.equal(userSignal(items, opts).action, "land");
  assert.equal(userSignal(items, opts).by, "alice"); // the dispatcher tells the lander who approved
  assert.equal(userSignal(items.slice(0, 2), opts), null);
});

test("signals: reject wins, Approve beats feedback, Request changes without text is feedback", () => {
  const m = c(1, marker("awaiting-approval"));
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true }), c(3, "/reject")], opts).action, "reject");
  assert.equal(userSignal([m, c(2, "nit: rename"), c(3, "", "alice", { approved: true })], opts).action, "land");
  assert.equal(userSignal([m, c(2, "", "alice", { changes: true })], opts).action, "revise");
});

test("signals: /approve counts only on a maintainer's own PR and only after the head commit", () => {
  const m = c(1, marker("awaiting-approval"));
  const own = { ...opts, prAuthor: "alice", headAt: c(3).at };
  assert.equal(userSignal([m, c(5, " /approve ")], own).action, "land");
  // Stale: older than the head commit; neither approval nor feedback.
  assert.equal(userSignal([m, c(2, "/approve")], own), null);
  // Not exactly /approve: feedback.
  assert.equal(userSignal([m, c(5, "/approve but fix the typo")], own).action, "revise");
  // A bot-authored PR has a real Approve button; a bare /approve comment there is ignored, not feedback.
  assert.equal(userSignal([m, c(5, "/approve")], { ...opts, prAuthor: "agent-app[bot]", headAt: c(3).at }), null);
  // The command is configurable (approveCommand in .github/apm.yml).
  assert.equal(userSignal([m, c(5, "/ship")], { ...own, approveCommand: "/ship" }).action, "land");
  assert.equal(userSignal([m, c(5, "/approve")], { ...own, approveCommand: "/ship" }).action, "revise");
});

test("signals: an Approve review covers the commit it was given on; a later push needs a new approval", () => {
  const m = c(1, marker("awaiting-approval"));
  const head = { ...opts, headSha: "bbb" };
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "bbb" })], head).action, "land");
  // Stale: given on an older commit; neither approval nor feedback, even with a review body.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" })], head), null);
  assert.equal(userSignal([m, c(2, "LGTM", "alice", { approved: true, commit: "aaa" })], head), null);
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" }), c(3, "", "alice", { approved: true, commit: "bbb" })], head).action, "land");
  // Feedback next to a stale approval is still feedback.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" }), c(3, "rename X")], head).action, "revise");
  // Without the head or the review's commit (older callers), an approval counts as before.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" })], opts).action, "land");
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true })], head).action, "land");
  // GitHub reports no commit (null): it cannot be shown to be the head, so it is stale.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: null })], head), null);
  // A changed PR posts a new phase marker, which also moves the line past the old approval.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "bbb" }), c(3, `${marker("awaiting-approval")}\n[claude] changed after approval`)], head), null);
});

test("blocked: agent-stuck issues resume, manual blocks return the reply time", () => {
  const stuck = [c(1, `${marker("needs-user")}\n**Reason**`), c(2, "use option A")];
  assert.equal(resumeSignal(stuck, opts).action, "revise");
  assert.equal(blockedReply(stuck, opts), null);
  const manual = [c(1, `${marker("plan")}\nplan`), c(2, `${marker("blocked")}\n**Needed** pick one`), c(3, "B", "stranger"), c(4, "B")];
  assert.equal(resumeSignal(manual, opts), null);
  assert.equal(blockedReply(manual, opts), c(4).at);
  assert.equal(blockedReply(manual.slice(0, 3), opts), null);
});

const catalog = [
  { name: "Priority:P0", group: "priority" }, { name: "Priority:P1", group: "priority" }, { name: "Priority:P2", group: "priority" },
  { name: "Size:S", group: "size" }, { name: "Size:M", group: "size" }, { name: "Explore", group: "mode" },
];

test("pickIssue: priority by catalog order, then number; open dependencies wait; pattern is configurable", () => {
  const issues = [
    { number: 5, labels: [{ name: "Priority:P2" }] },
    { number: 9, labels: [{ name: "Priority:P0" }], body: "Depends on #3" },
    { number: 7, labels: [{ name: "Priority:P1" }] },
    { number: 2, labels: [] },
  ];
  assert.equal(pickIssue(issues, new Set([3]), "Depends on #(\\d+)", catalog).number, 7);
  assert.equal(pickIssue(issues, new Set(), "Depends on #(\\d+)", catalog).number, 9);
  assert.equal(pickIssue([{ number: 1, body: "needs #4 first", labels: [] }], new Set([4]), "needs #(\\d+)", catalog), null);
});

test("labels by group, not name: a repository's own priority and size names work", () => {
  const own = [{ name: "Urgent", group: "priority" }, { name: "Soon", group: "priority" }, { name: "Tiny", group: "size" }, { name: "Spike", group: "mode" }];
  const issues = [{ number: 1, labels: ["Soon"] }, { number: 3, labels: ["Urgent"] }, { number: 2, labels: ["Priority:P0"] }];
  // "Priority:P0" is not in this repository's priority group, so it means nothing here.
  assert.equal(pickIssue(issues, new Set(), "#(\\d+)", own).number, 3);
  assert.equal(modelFor({ labels: ["Tiny"] }, { Tiny: "small", default: "big" }, own), "small");
  assert.equal(modelFor({ labels: ["Tiny", "Spike"] }, { Spike: "deep", Tiny: "small" }, own), "deep");
  assert.equal(modelFor({ labels: ["Size:S"] }, { S: "small", default: "big" }, own), "big");
});

test("modelFor: a mode label decides alone (its model or default); else size by full name or after Key:; else default", () => {
  const models = { S: "small", default: "big" };
  assert.equal(modelFor({ labels: ["Size:S"] }, models, catalog), "small");
  assert.equal(modelFor({ labels: ["Size:S"] }, { "Size:S": "exact", S: "small" }, catalog), "exact");
  assert.equal(modelFor({ labels: ["Size:S", "Explore"] }, models, catalog), "big");
  assert.equal(modelFor({ labels: ["Size:S", "Explore"] }, { ...models, Explore: "deep" }, catalog), "deep");
  assert.equal(modelFor({ labels: ["Size:M"] }, models, catalog), "big");
  assert.equal(modelFor({ labels: [] }, {}, catalog), "");
  assert.throws(() => modelFor({ labels: [] }, models), /label catalog/);
  assert.throws(() => pickIssue([], new Set(), "#(\\d+)"), /label catalog/);
});

test("results and branches", () => {
  assert.equal(stateAfter("done"), null);
  assert.equal(stateAfter("awaiting-approval"), "PendingReview");
  assert.ok(STATES.includes("Verifying") && !REQUIRED_STATES.includes("Verifying"));
  assert.equal(stateAfter("design-review"), "PendingDesign");
  assert.equal(stateAfter("whatever"), "Blocked");
  assert.equal(branchFor("agent/issue-", 12), "agent/issue-12");
  assert.equal(issueFromBranch("agent/issue-", "agent/issue-12"), 12);
  assert.equal(issueFromBranch("agent/issue-", "agent/issue-12x"), null);
  assert.equal(issueFromBranch("agent/issue-", "feature/12"), null);
});

test("parseRetryAt: dated and time-only, local time, rolls to tomorrow", () => {
  const now = new Date(2026, 11, 4, 22, 0);
  assert.equal(parseRetryAt("try again at Dec 6th, 2026 1:05 AM.", now), new Date(2026, 11, 6, 1, 5).getTime());
  assert.equal(parseRetryAt("try again at 11:18 PM.", now), new Date(2026, 11, 4, 23, 18).getTime());
  assert.equal(parseRetryAt("try again at 9:00 PM.", now), new Date(2026, 11, 5, 21, 0).getTime());
  assert.equal(parseRetryAt("try again at 12:00 AM.", now), new Date(2026, 11, 5, 0, 0).getTime());
  assert.equal(parseRetryAt("nothing here", now), null);
});

test("tickChecklist: ticks closed children only", () => {
  const { body, children } = tickChecklist("- [ ] #1 a\n- [x] #2 b\n* [ ] #3 c\n", (n) => n !== 3);
  assert.deepEqual(children, [1, 2, 3]);
  assert.equal(body, "- [x] #1 a\n- [x] #2 b\n* [ ] #3 c\n");
});

test("model tiers: labels and roles name a tier or a model id; a revise or land run gets the issue's model", async () => {
  const { resolveProvider } = await import("../workflow/lib/providers.mjs");
  const { jobModel } = await import("../workflow/lib/dispatch.mjs");
  const tiers = { light: "haiku", standard: "sonnet", deep: "opus" };
  assert.equal(resolveTier("standard", tiers), "sonnet");
  assert.equal(resolveTier("gpt-x", tiers), "gpt-x", "a value that is not a tier is a model id");
  assert.equal(resolveTier("", tiers), "");
  assert.equal(resolveTier("toString", tiers), "toString", "only own keys are tiers");
  assert.equal(modelFor({ labels: ["Size:S"] }, { S: "standard", default: "deep" }, catalog, tiers), "sonnet");
  assert.equal(modelFor({ labels: ["Explore"] }, { S: "standard", Explore: "deep" }, catalog, tiers), "opus");
  // Built-in claude: the same models as before, now through tiers; the verifier on standard.
  const claude = resolveProvider({ providers: {} }, "claude");
  assert.equal(modelFor({ labels: ["Size:S"] }, claude.models, catalog, claude.tiers), "sonnet");
  assert.equal(modelFor({ labels: ["Size:M"] }, claude.models, catalog, claude.tiers), "opus");
  assert.equal(modelForRole(claude, "verifier"), "sonnet");
  assert.equal(modelForRole(claude, "planner"), "");
  // A personal override merges: a new tier, a role on it, the rest kept.
  const mine = resolveProvider({ providers: { claude: { tiers: { deep: "opus-next" }, roles: { planner: "deep", setup: "light" } } } }, "claude");
  assert.equal(modelForRole(mine, "planner"), "opus-next");
  assert.equal(modelForRole(mine, "setup"), "haiku");
  assert.equal(modelForRole(mine, "verifier"), "sonnet");
  assert.deepEqual(MODEL_ROLES, ["verifier", "reviewer", "planner", "deployer", "setup"]);
  assert.ok(DISPATCH_ROLES.includes("deployer"));
  assert.equal(modelForRole(claude, "deployer"), "sonnet");
  assert.equal(modelForRole(resolveProvider({ providers: {} }, "codebuddy"), "deployer"), "hy4std");
  assert.equal(modelForRole(resolveProvider({ providers: {} }, "agy"), "deployer"), "gemini-4-neon-medium");
  assert.equal(modelForRole(resolveProvider({ providers: {} }, "agy:gemini"), "deployer"), "gemini-4-neon-medium");
  assert.equal(modelForRole(resolveProvider({ providers: {} }, "agy:claude-gpt"), "deployer"), "claude-sonnet-5-5-high");
  // The dispatcher: a new implementer brings its model; revise and land use the issue's, as the implementer did.
  assert.equal(jobModel({ phase: "implement", model: "haiku" }, { labels: [{ name: "Size:M" }] }, claude, catalog), "haiku");
  assert.equal(jobModel({ phase: "land" }, { labels: [{ name: "Size:S" }] }, claude, catalog), "sonnet");
  assert.equal(jobModel({ phase: "revise" }, null, claude, catalog), "opus");
});

test("models.default may name another entry: unsized work runs as M, at M's effort, and says where its size came from", async () => {
  const { resolveProvider } = await import("../workflow/lib/providers.mjs");
  const models = { S: "small", M: ["mid", "small"], default: "M" };
  assert.equal(modelFor({ labels: [] }, models, catalog), "mid");
  assert.equal(modelFor({ labels: ["Size:M"] }, { S: "small", default: "S" }, catalog), "small", "a size without an entry takes the default's entry");
  assert.equal(modelFor({ labels: ["Explore"] }, models, catalog), "mid");
  assert.equal(modelFor({ labels: [] }, { default: "Size:M", "Size:M": "exact" }, catalog), "exact", "the full label name works too");
  assert.equal(modelFor({ labels: [] }, { default: "deep" }, catalog, { deep: "opus" }), "opus", "a value that is no entry stays a tier or model id");
  assert.equal(modelFor({ labels: [] }, { default: "default" }, catalog), "default");
  assert.deepEqual(sizeChoice({ labels: [] }, models, catalog), { entry: "M", from: "default", label: null });
  assert.deepEqual(sizeChoice({ labels: ["Size:M"] }, { S: "small", default: "S" }, catalog), { entry: "S", from: "default", label: "Size:M" });
  assert.deepEqual(sizeChoice({ labels: ["Size:S"] }, models, catalog), { entry: "S", from: "label", label: "Size:S" });
  assert.deepEqual(sizeChoice({ labels: ["Explore", "Size:S"] }, models, catalog), { entry: "M", from: "mode", label: "Explore" });
  assert.deepEqual(sizeChoice({ labels: [] }, {}, catalog), { entry: null, from: "default", label: null });

  const full = [...catalog, { name: "Size:L", group: "size" }, { name: "Design", group: "mode" }];
  // Built-in claude: unsized work is M (opus first, sonnet next) at medium effort, not the deepest setting.
  const claude = resolveProvider({ providers: {} }, "claude");
  const none = modelChoice({ labels: [] }, claude, full);
  assert.deepEqual([none.model, none.models, none.effort, none.sizeFrom, none.entry], ["opus", ["opus", "sonnet"], "medium", "default", "M"]);
  assert.equal(describeSize(none), "no Size label: models.default -> M");
  const s = modelChoice({ labels: ["Size:S"] }, claude, full);
  assert.deepEqual([s.model, s.effort, describeSize(s)], ["sonnet", "medium", "size from label Size:S"]);
  assert.equal(modelChoice({ labels: ["Size:L"] }, claude, full).effort, "high");
  assert.equal(modelChoice({ labels: ["Design"] }, claude, full).effort, "high");
  assert.equal(describeSize(modelChoice({ labels: ["Design"] }, claude, full)), "mode label Design");
  assert.equal(describeSize(modelChoice({ labels: ["Explore"] }, claude, full)), "mode label Explore (no entry: models.default -> M)");
  assert.equal(describeSize({ sizeFrom: "default", label: "Size:X", entry: "default" }), "Size:X has no models entry: models.default");
  assert.equal(modelChoice({ labels: [] }, claude, full, "low").effort, "low", "the overseer's override wins");
  // efforts follow the entry the default names, unless a label has its own.
  const p = { tiers: { deep: "opus" }, models: { M: "deep", default: "M" }, efforts: { deep: "high", M: "low", default: "medium" } };
  assert.equal(effortForIssue({ labels: [] }, p, catalog), "low");
  assert.equal(effortForIssue({ labels: [] }, { ...p, efforts: { deep: "high", default: "medium" } }, catalog), "high", "no efforts.M: the tier's");
  // The agy adapter and its pools share the default.
  for (const target of ["agy", "agy:gemini", "agy:claude-gpt"]) {
    const a = resolveProvider({ providers: {} }, target);
    assert.equal(modelChoice({ labels: [] }, a, catalog).entry, "M", target);
    assert.equal(modelChoice({ labels: [] }, a, catalog).effort, "medium", target);
  }
});

test("doctor's depth check: a models.default deeper than the M entry is a problem", () => {
  const tiers = { light: "haiku", standard: "sonnet", deep: "opus" };
  assert.equal(tierDepth("deep", tiers), 2);
  assert.equal(tierDepth("sonnet", tiers), 1);
  assert.equal(tierDepth("gpt-x", tiers), -1);
  assert.equal(defaultDepthProblem({ tiers, models: { M: "standard", default: "M" } }), null);
  assert.equal(defaultDepthProblem({ tiers, models: { M: ["deep", "standard"], default: ["deep", "standard"] } }), null);
  assert.match(defaultDepthProblem({ tiers, models: { M: "standard", default: "deep" } }), /models\.default starts with deep, deeper than the M entry \(standard\)/);
  assert.match(defaultDepthProblem({ tiers, models: { M: "sonnet", default: ["opus"] } }), /deeper/, "model ids count by their tier");
  assert.equal(defaultDepthProblem({ tiers, models: { default: "deep" } }), null, "no M entry: nothing to compare");
  assert.equal(defaultDepthProblem({ tiers, models: { M: "standard", default: "gpt-x" } }), null, "unknown depth: no warning");
});

test("built-in providers: an M-sized issue resolves to a model matching the depth of efforts.M", async () => {
  const { PROVIDERS, resolveProvider } = await import("../workflow/lib/providers.mjs");
  const full = [...catalog, { name: "Size:L", group: "size" }, { name: "Design", group: "mode" }];
  const targets = [];
  for (const [name, def] of Object.entries(PROVIDERS)) {
    targets.push(name);
    for (const pool of Object.keys(def.pools || {})) targets.push(`${name}:${pool}`);
  }
  for (const target of targets) {
    const p = resolveProvider({ providers: {} }, target);
    const mChoice = modelChoice({ labels: ["Size:M"] }, p, full);
    const defaultChoice = modelChoice({ labels: [] }, p, full);
    if (p.efforts?.M) {
      assert.equal(mChoice.effort, p.efforts.M, `${target}: Size:M effort must match efforts.M`);
      assert.equal(defaultChoice.effort, p.efforts.M, `${target}: default effort must match efforts.M`);
      const suffix = effortFromModel(mChoice.model);
      if (suffix) assert.equal(suffix, p.efforts.M, `${target}: resolved M model ${mChoice.model} must match efforts.M (${p.efforts.M})`);
    }
  }
  // Gemini defaults specifically: M starts with medium, fallback high; L keeps xhigh first.
  for (const target of ["agy", "agy:gemini"]) {
    const p = resolveProvider({ providers: {} }, target);
    assert.deepEqual(modelChoice({ labels: ["Size:M"] }, p, full).models, ["gemini-4-neon-medium", "gemini-4-neon-high"], target);
    assert.deepEqual(modelChoice({ labels: [] }, p, full).models, ["gemini-4-neon-medium", "gemini-4-neon-high"], target);
    assert.equal(modelChoice({ labels: ["Size:L"] }, p, full).model, "gemini-4-neon-xhigh", target);
    assert.equal(modelChoice({ labels: ["Size:L"] }, p, full).effort, "xhigh", target);
  }
});

test("agyEffortProblem: flags --effort with depth-suffixed models and allows clean configs", async () => {
  const { resolveProvider } = await import("../workflow/lib/providers.mjs");
  assert.equal(effortFromModel("gemini-4-neon-medium"), "medium");
  assert.equal(effortFromModel("gemini-4-neon-xhigh"), "xhigh");
  assert.equal(effortFromModel("opus"), "");
  assert.equal(commandPassesEffort(["agy", "--effort={effort}"]), true);
  assert.equal(commandPassesEffort(["agy", "--effort", "medium"]), true);
  assert.equal(commandPassesEffort(["agy", "--model={model}"]), false);

  for (const target of ["agy", "agy:gemini", "agy:claude-gpt"]) {
    assert.equal(agyEffortProblem(resolveProvider({ providers: {} }, target)), null, `${target} built-in defaults are clean`);
  }
  const withWork = resolveProvider(
    { providers: { agy: { command: ["agy", "-p", "{prompt}", "--model={model}", "--effort={effort}"] } } },
    "agy:gemini",
  );
  assert.deepEqual(agyEffortProblem(withWork)?.commands, ["command"]);

  const withReview = resolveProvider(
    { providers: { agy: { review: { command: ["agy", "-p", "{files}", "--model={model}", "--effort", "{effort}"] } } } },
    "agy:gemini",
  );
  assert.deepEqual(agyEffortProblem(withReview)?.commands, ["review.command"]);

  const withoutSuffix = {
    command: ["agy", "-p", "{prompt}", "--model={model}", "--effort={effort}"],
    tiers: { deep: "gemini-4-neon-high" },
    models: { M: ["gemini-pro-orchestrator"], default: "M" },
    roles: { verifier: "gemini-pro-orchestrator", reviewer: "gemini-4-neon-medium" },
    review: { command: ["agy", "-p", "{files}", "--model={model}", "--mode", "plan"] },
  };
  assert.equal(agyEffortProblem(withoutSuffix), null, "non-suffixed work models do not conflict even if reviewer has a depth suffix on a clean review.command");

  const literalNonSuffixed = resolveProvider(
    { providers: { agy: { command: ["agy", "-p", "{prompt}", "--model=gemini-pro-orchestrator", "--effort={effort}"] } } },
    "agy:gemini",
  );
  assert.equal(agyEffortProblem(literalNonSuffixed), null, "literal non-suffixed --model without {model} does not conflict with inherited models");

  const literalConflict = {
    command: ["agy", "-p", "{prompt}", "--model=gemini-4-neon-high", "--effort=medium"],
    models: {},
    roles: {},
  };
  assert.deepEqual(agyEffortProblem(literalConflict)?.models, ["gemini-4-neon-high"]);
});

test("phaseOf reads the leading run of marker lines; the last phase marker wins", () => {
  assert.equal(phaseOf("<!-- apm:design-review -->\n[claude] x"), "design-review");
  assert.equal(phaseOf("<!-- apm:report -->\n<!-- apm:design-review -->\n[claude] x"), "design-review");
  assert.equal(phaseOf("<!-- apm:design-review -->\n<!-- apm:report -->\ntext"), "design-review");
  assert.equal(phaseOf("<!-- apm:plan -->\n<!-- apm:done -->\ntext"), "done");
  assert.equal(phaseOf("<!-- apm:report -->\n<!-- ops:report -->\n<!-- apm:needs-user -->"), "needs-user");
  assert.equal(phaseOf("<!-- apm:plan --> text"), "plan");
  assert.equal(phaseOf("\n  <!-- apm:plan -->"), "plan");
  assert.equal(phaseOf("<!-- apm:report -->\n[claude] text\n<!-- apm:design-review -->"), null); // below the run
  assert.equal(phaseOf("<!-- apm:report -->\n\n<!-- apm:design-review -->"), null); // a blank line ends the run
  assert.equal(phaseOf("```\n<!-- apm:design-review -->\n```"), null);
  assert.equal(phaseOf("see <!-- apm:design-review -->"), null);
  assert.equal(phaseOf("<!-- apm:note -->\ntext"), null);
  assert.equal(phaseOf(""), null);
});

test("isBlockerNote reads the leading marker lines too; CRLF is accepted", () => {
  assert.equal(isBlockerNote("<!-- apm:blocked -->\ntext"), true);
  assert.equal(isBlockerNote("<!-- apm:report -->\n<!-- apm:blocked -->\ntext"), true);
  assert.equal(isBlockerNote("text\n<!-- apm:blocked -->"), false);
  assert.equal(phaseOf("<!-- apm:report -->\r\n<!-- apm:design-review -->\r\n[claude] x"), "design-review");
});
