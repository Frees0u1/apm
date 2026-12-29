import assert from "node:assert/strict";
import test from "node:test";
import {
  agyEffortProblem, blockedReply, branchFor, commandPassesEffort, defaultDepthProblem, describeSize, effortForIssue, effortFromModel, modelChoice, sizeChoice, tierDepth, isAgentItem, issueFromBranch, marker, MODEL_ROLES, modelFor, modelForRole, resolveTier, isBlockerNote, queueOrder, compareQueue, phaseOf, resumeSignal, stateAfter, tickChecklist, userSignal,
} from "../workflow/lib/protocol.mjs";

const opts = { maintainers: ["alice"], agents: ["claude", "codex"] };

test("Explore warns only when the first model is light", async () => {
  const { exploreLightProblem } = await import("../workflow/lib/protocol.mjs");
  const tiers = { deep: "opus", light: "luna", standard: "sol" };
  for (const Explore of ["light", ["luna", "standard"]]) {
    assert.match(exploreLightProblem({ tiers, models: { Explore } }), /light/);
  }
  for (const Explore of ["standard", "deep", undefined, "unknown", ["sol", "light"]]) {
    assert.equal(exploreLightProblem({ tiers, models: { Explore } }), null);
  }
});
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
  assert.equal(userSignal(items, opts).action, "approve");
  assert.equal(userSignal(items, opts).by, "alice"); // the merge names who approved
  assert.equal(userSignal(items.slice(0, 2), opts), null);
});

test("signals: reject wins, Approve beats feedback, Request changes without text is feedback", () => {
  const m = c(1, marker("awaiting-approval"));
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true }), c(3, "/reject")], opts).action, "reject");
  assert.equal(userSignal([m, c(2, "nit: rename"), c(3, "", "alice", { approved: true })], opts).action, "approve");
  assert.equal(userSignal([m, c(2, "", "alice", { changes: true })], opts).action, "revise");
});

test("signals: /approve counts only on a maintainer's own PR and only after the head commit", () => {
  const m = c(1, marker("awaiting-approval"));
  const own = { ...opts, prAuthor: "alice", headAt: c(3).at };
  assert.equal(userSignal([m, c(5, " /approve ")], own).action, "approve");
  // Stale: older than the head commit; neither approval nor feedback.
  assert.equal(userSignal([m, c(2, "/approve")], own), null);
  // Not exactly /approve: feedback.
  assert.equal(userSignal([m, c(5, "/approve but fix the typo")], own).action, "revise");
  // A bot-authored PR has a real Approve button; a bare /approve comment there is ignored, not feedback.
  assert.equal(userSignal([m, c(5, "/approve")], { ...opts, prAuthor: "agent-app[bot]", headAt: c(3).at }), null);
  // The command is configurable (approveCommand in .github/apm.yml).
  assert.equal(userSignal([m, c(5, "/ship")], { ...own, approveCommand: "/ship" }).action, "approve");
  assert.equal(userSignal([m, c(5, "/approve")], { ...own, approveCommand: "/ship" }).action, "revise");
});

test("signals: an Approve review covers the commit it was given on; a later push needs a new approval", () => {
  const m = c(1, marker("awaiting-approval"));
  const head = { ...opts, headSha: "bbb" };
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "bbb" })], head).action, "approve");
  // Stale: given on an older commit; neither approval nor feedback, even with a review body.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" })], head), null);
  assert.equal(userSignal([m, c(2, "LGTM", "alice", { approved: true, commit: "aaa" })], head), null);
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" }), c(3, "", "alice", { approved: true, commit: "bbb" })], head).action, "approve");
  // Feedback next to a stale approval is still feedback.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" }), c(3, "rename X")], head).action, "revise");
  // Without the head or the review's commit (older callers), an approval counts as before.
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true, commit: "aaa" })], opts).action, "approve");
  assert.equal(userSignal([m, c(2, "", "alice", { approved: true })], head).action, "approve");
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

const numbers = (xs) => xs.map((x) => x.issue.number);
const D = "Depends on #(\\d+)";

test("queueOrder: priority by catalog order (unlabeled last), then lowest number, newest-first input; open dependencies wait", () => {
  const issues = [
    { number: 9, labels: [{ name: "Priority:P0" }], body: "Depends on #3" },
    { number: 7, labels: [{ name: "Priority:P1" }] },
    { number: 5, labels: [{ name: "Priority:P2" }] },
    { number: 4, labels: [] },
    { number: 2, labels: [] },
    { number: 6, labels: [{ name: "Priority:P1" }] },
  ];
  const q = queueOrder(issues, { open: new Set([3]), dependsPattern: D, catalog });
  assert.deepEqual(numbers(q.ready), [6, 7, 5, 2, 4]);
  assert.deepEqual(q.ready.map((r) => r.rank), [1, 2, 3, 4, 5]);
  assert.equal(q.ready[0].why, "Priority:P1, then lowest issue number");
  assert.equal(q.ready[3].why, "no priority, then lowest issue number");
  assert.deepEqual(q.waiting.map((w) => [w.issue.number, w.on]), [[9, [3]]]);
  // The dependency closes: the issue takes its ranked place. Any input order gives the same result.
  const after = queueOrder([...issues].reverse(), { open: new Set(), dependsPattern: D, catalog });
  assert.deepEqual(numbers(after.ready), [9, 6, 7, 5, 2, 4]);
  assert.equal(queueOrder([{ number: 1, body: "needs #4 first", labels: [] }], { open: new Set([4]), dependsPattern: "needs #(\\d+)", catalog }).ready.length, 0);
  // A changed priority changes the next call's order.
  const bumped = issues.map((i) => (i.number === 4 ? { ...i, labels: [{ name: "Priority:P0" }] } : i));
  assert.equal(queueOrder(bumped, { open: new Set([3]), dependsPattern: D, catalog }).ready[0].issue.number, 4);
  assert.deepEqual([{ number: 3, labels: [] }, { number: 1, labels: [] }].sort(compareQueue(catalog)).map((i) => i.number), [1, 3]);
});

test("queueOrder: waiting issues list prerequisites before dependents; a dependency cycle ends with both waiting", () => {
  const issues = [
    { number: 10, labels: [{ name: "Priority:P0" }], body: "Depends on #20" },
    { number: 20, labels: [{ name: "Priority:P2" }], body: "Depends on #30" },
    { number: 30, labels: [], body: "Depends on #99" },
  ];
  const q = queueOrder(issues, { open: new Set([10, 20, 30, 99]), dependsPattern: D, catalog });
  assert.deepEqual(q.ready, []);
  assert.deepEqual(q.waiting.map((w) => w.issue.number), [30, 20, 10]);
  assert.deepEqual(q.waiting.map((w) => w.on), [[99], [30], [20]]);
  const cycle = [{ number: 2, labels: [], body: "Depends on #1" }, { number: 1, labels: [], body: "Depends on #2" }];
  const c = queueOrder(cycle, { open: new Set([1, 2]), dependsPattern: D, catalog });
  assert.deepEqual([c.ready.length, c.waiting.map((w) => w.issue.number)], [0, [1, 2]]);
  // A lower-numbered dependent outside the cycle comes after its prerequisite (10 is on the cycle, 5 follows it; 11 is the cycle's other member).
  const outside = [{ number: 5, labels: [], body: "Depends on #10" }, { number: 10, labels: [], body: "Depends on #11" }, { number: 11, labels: [], body: "Depends on #10" }];
  assert.deepEqual(queueOrder(outside, { open: new Set([5, 10, 11]), dependsPattern: D, catalog }).waiting.map((w) => w.issue.number), [10, 5, 11]);
});

test("labels by group, not name: a repository's own priority and size names work", () => {
  const own = [{ name: "Urgent", group: "priority" }, { name: "Soon", group: "priority" }, { name: "Tiny", group: "size" }, { name: "Spike", group: "mode" }];
  const issues = [{ number: 1, labels: ["Soon"] }, { number: 3, labels: ["Urgent"] }, { number: 2, labels: ["Priority:P0"] }];
  // "Priority:P0" is not in this repository's priority group, so it means nothing here.
  assert.equal(queueOrder(issues, { open: new Set(), dependsPattern: "#(\\d+)", catalog: own }).ready[0].issue.number, 3);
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
  assert.throws(() => queueOrder([], { open: new Set(), dependsPattern: "#(\\d+)" }), /label catalog/);
});

test("results and branches", () => {
  assert.equal(stateAfter("done"), null);
  assert.equal(stateAfter("awaiting-approval"), "PendingReview");
  assert.equal(stateAfter("design-review"), "PendingDesign");
  assert.equal(stateAfter("whatever"), "Blocked");
  assert.equal(branchFor("agent/issue-", 12), "agent/issue-12");
  assert.equal(issueFromBranch("agent/issue-", "agent/issue-12"), 12);
  assert.equal(issueFromBranch("agent/issue-", "agent/issue-12x"), null);
  assert.equal(issueFromBranch("agent/issue-", "feature/12"), null);
});

test("tickChecklist: ticks closed children only", () => {
  const { body, children } = tickChecklist("- [ ] #1 a\n- [x] #2 b\n* [ ] #3 c\n", (n) => n !== 3);
  assert.deepEqual(children, [1, 2, 3]);
  assert.equal(body, "- [x] #1 a\n- [x] #2 b\n* [ ] #3 c\n");
});

test("model tiers: labels and roles name a tier or a model id; they resolve through the catalog", async () => {
  const { resolveProvider } = await import("../workflow/lib/providers.mjs");
  const tiers = { light: "haiku", standard: "sonnet", deep: "opus" };
  assert.equal(resolveTier("standard", tiers), "sonnet");
  assert.equal(resolveTier("gpt-x", tiers), "gpt-x", "a value that is not a tier is a model id");
  assert.equal(resolveTier("", tiers), "");
  assert.equal(resolveTier("toString", tiers), "toString", "only own keys are tiers");
  assert.equal(modelFor({ labels: ["Size:S"] }, { S: "standard", default: "deep" }, catalog, tiers), "sonnet");
  assert.equal(modelFor({ labels: ["Explore"] }, { S: "standard", Explore: "deep" }, catalog, tiers), "opus");
  // Built-in claude: S and M start on standard (sonnet); L and Design stay on deep (opus); verifier on standard.
  const claude = resolveProvider({ providers: {} }, "claude");
  assert.equal(modelFor({ labels: ["Size:S"] }, claude.models, catalog, claude.tiers), "sonnet");
  assert.equal(modelFor({ labels: ["Size:M"] }, claude.models, catalog, claude.tiers), "sonnet");
  assert.equal(modelForRole(claude, "verifier"), "sonnet");
  assert.equal(modelForRole(claude, "planner"), "");
  // A personal override merges: a new tier, a role on it, the rest kept.
  const mine = resolveProvider({ providers: { claude: { tiers: { deep: "opus-next" }, roles: { planner: "deep", setup: "light" } } } }, "claude");
  assert.equal(modelForRole(mine, "planner"), "opus-next");
  assert.equal(modelForRole(mine, "setup"), "haiku");
  assert.equal(modelForRole(mine, "verifier"), "sonnet");
  assert.deepEqual(MODEL_ROLES, ["verifier", "reviewer", "planner", "setup", "follow-up"]);
  // The dispatcher: implementers (including revise) use the issue's model.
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
  // Built-in claude: unsized work is M (sonnet first, opus next) at medium effort, not the deepest setting.
  const claude = resolveProvider({ providers: {} }, "claude");
  const none = modelChoice({ labels: [] }, claude, full);
  assert.deepEqual([none.model, none.models, none.effort, none.sizeFrom, none.entry], ["sonnet", ["sonnet", "opus"], "medium", "default", "M"]);
  assert.equal(describeSize(none), "no Size label: models.default -> M");
  const s = modelChoice({ labels: ["Size:S"] }, claude, full);
  assert.deepEqual([s.model, s.effort, describeSize(s)], ["sonnet", "medium", "size from label Size:S"]);
  assert.equal(modelChoice({ labels: ["Size:L"] }, claude, full).effort, "high");
  assert.equal(modelChoice({ labels: ["Design"] }, claude, full).effort, "high");
  assert.equal(describeSize(modelChoice({ labels: ["Design"] }, claude, full)), "mode label Design");
  assert.equal(describeSize(modelChoice({ labels: ["Explore"] }, claude, full)), "mode label Explore (no entry: models.default -> M)");
  assert.equal(describeSize({ sizeFrom: "default", label: "Size:X", entry: "default" }), "Size:X has no models entry: models.default");
  assert.equal(modelChoice({ labels: [] }, claude, full, "low").effort, "low", "the supervisor's override wins");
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
  // Gemini defaults specifically: M starts with medium, fallback high; L keeps xhigh first; setup is light.
  for (const target of ["agy", "agy:gemini"]) {
    const p = resolveProvider({ providers: {} }, target);
    assert.deepEqual(modelChoice({ labels: ["Size:M"] }, p, full).models, ["gemini-4-neon-medium", "gemini-4-neon-high"], target);
    assert.deepEqual(modelChoice({ labels: [] }, p, full).models, ["gemini-4-neon-medium", "gemini-4-neon-high"], target);
    assert.equal(modelChoice({ labels: ["Size:L"] }, p, full).model, "gemini-4-neon-xhigh", target);
    assert.equal(modelChoice({ labels: ["Size:L"] }, p, full).effort, "xhigh", target);
    assert.equal(modelForRole(p, "setup"), "gemini-4-carbon-low", target);
  }
  const cg = resolveProvider({ providers: {} }, "agy:claude-gpt");
  assert.deepEqual(modelChoice({ labels: ["Size:M"] }, cg, full).models, ["claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"]);
  assert.equal(modelForRole(cg, "setup"), "claude-sonnet-5-5-low");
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
