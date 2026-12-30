import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ADJECTIVES, PROVIDER_COLOR, AGENT_PROVIDERS, agentLabel, agentName, cardAgents, fnv1a, issueAgents, issueCardAgents, itemAgents, namesFor, profileAction, runsLedger, providerOf, rowLabel, SURNAMES, visibleAgents,
  type PaseoAgentInfo,
} from "../shared/agents.ts";
import type { AgentProvider } from "../shared/agents.ts";
import { KNOWN_PROVIDERS } from "../shared/config-schema.mjs";
import { providerOf as sharedProviderOf } from "../shared/provider-of.mjs";
import { agentsOf, cardFactsOf, engineRecordsOf, mergedLocalOf, supervisorAgent, repoAgents, stateDirOf } from "../server/agents.ts";

test("names: 64 x 64 Docker-style words, stable for an id, _2 on a clash", () => {
  assert.equal(ADJECTIVES.length, 64);
  assert.equal(SURNAMES.length, 64);
  assert.equal(new Set(ADJECTIVES).size, 64);
  assert.equal(new Set(SURNAMES).size, 64);
  for (const w of [...ADJECTIVES, ...SURNAMES]) assert.match(w, /^[a-z]+$/);
  assert.equal(fnv1a(""), 2166136261);
  assert.equal(fnv1a("a"), 0xe40c292c); // the reference FNV-1a value
  const n = agentName("a9ae2e30609eb29d0");
  assert.match(n, /^[a-z]+_[a-z]+$/);
  assert.equal(agentName("a9ae2e30609eb29d0"), n);
  assert.deepEqual(namesFor(["x", "y", "x"]), [agentName("x"), agentName("y"), `${agentName("x")}_2`]);
});

test("providers: pools are cut at the colon, anything else is other", () => {
  assert.equal(providerOf, sharedProviderOf);
  assert.deepEqual([...AGENT_PROVIDERS], KNOWN_PROVIDERS);
  assert.equal(providerOf("claude"), "claude");
  assert.equal(providerOf("agy:gemini"), "agy");
  assert.equal(providerOf("agy:claude-gpt"), "agy");
  assert.equal(providerOf("Codex"), "codex");
  assert.equal(providerOf("  Claude : sonnet "), "claude");
  for (const p of ["codebuddy", "opencode", "muse"]) assert.equal(providerOf(p), p);
  assert.equal(providerOf("cursor"), "other");
  assert.equal(providerOf(""), "other");
  assert.equal(providerOf(undefined), "other");
  assert.equal(providerOf(null), "other");
  assert.equal(providerOf("toString"), "other");
});

test("providers: Paseo provider ids and pools draw the same kit provider", () => {
  for (const p of ["antigravity", "agy", "agy:gemini", "agy:claude-gpt", " Antigravity ", "ANTIGRAVITY:x"]) assert.equal(providerOf(p), "agy", p);
  assert.equal(providerOf("codebuddy-code"), "codebuddy");
  assert.equal(providerOf("codebuddy-code:glm"), "codebuddy");
  assert.equal(providerOf("constructor"), "other");
});

test("card: a Paseo snapshot with the provider id antigravity draws the agy color", () => {
  const snapshots = new Map([
    ["g1", snap("g1", { provider: "antigravity", labels: { "apm.repo": "acme/widgets", "apm.issue": "28", "apm.role": "implementer" } })],
    ["b1", snap("b1", { provider: "codebuddy-code", labels: { "apm.repo": "acme/widgets", "apm.issue": "28", "apm.role": "verifier" } })],
  ]);
  const list = cardAgents({ repo: "acme/widgets", number: 28, ledger: [], snapshots, supervisor: null });
  const byId = Object.fromEntries(list.map((a) => [a.id, a.provider])) as Record<string, AgentProvider>;
  assert.deepEqual(byId, { g1: "agy", b1: "codebuddy" });
  assert.equal(PROVIDER_COLOR[byId.g1 as AgentProvider], PROVIDER_COLOR.agy);
  assert.equal(PROVIDER_COLOR[byId.b1 as AgentProvider], PROVIDER_COLOR.codebuddy);
});

test("palette: every provider color reads on both card surfaces, and white reads on every one", () => {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const [provider, hex] of Object.entries(PROVIDER_COLOR)) {
    for (const surface of ["#fafafa", "#1E2120"]) assert.ok(ratio(hex, surface) >= 3.1, `${provider} on ${surface}`);
    assert.ok(ratio(hex, "#ffffff") >= 3.5, `white on ${provider}`);
  }
  assert.equal(new Set(Object.values(PROVIDER_COLOR)).size, Object.keys(PROVIDER_COLOR).length, "different providers have different colors");
});

const run = (issue: number | null, role: string, agentId: string | null, state: string, started: string, provider: string | null = null, pr: number | null = null) =>
  ({ v: 2, run: `${role}-${agentId}`, ref: { issue, pr }, role, state, backend: agentId ? { kind: "paseo", agentId } : null, provider, times: { admitted: started, started } });
const RUNS = [
  run(28, "implementer", "a1", "recorded", "2026-12-04T10:00:00Z", "agy:gemini"),
  run(28, "verifier", "v1", "running", "2026-12-04T12:00:00Z", "claude", 30),
  run(28, "lander", "r1", "recorded", "2026-12-04T12:00:00Z"), // not a board role (v2's lander)
  run(null, "verifier", "v9", "published", "2026-12-04T12:00:00Z", null, 30), // a PR without an issue
  run(null, "setup", "s1", "recorded", "2026-12-04T12:00:00Z"),
  run(29, "planner", "p1", "waiting", "2026-12-04T09:00:00Z"),
  run(31, "implementer", null, "queued", "2026-12-04T09:00:00Z"), // no agent yet
  "not a run",
];

test("ledger: one entry per run, live runs running, PR-only runs by their PR", () => {
  const ledger = runsLedger(RUNS);
  assert.deepEqual(ledger.map((a) => [a.issue, a.role, a.id, a.status, a.provider]), [
    [28, "implementer", "a1", "idle", "agy:gemini"],
    [28, "verifier", "v1", "running", "claude"],
    [30, "verifier", "v9", "idle", null],
    [29, "planner", "p1", "running", null],
    [31, "implementer", null, "running", null],
  ]);
  // itemAgents combines the PR number and its linked issue(s); a run without an agent cannot be shown.
  assert.deepEqual(itemAgents(ledger, [30, 28]).map((a) => [a.role, a.id]), [
    ["implementer", "a1"],
    ["verifier", "v1"],
    ["verifier", "v9"],
  ]);
  assert.deepEqual(issueAgents(ledger, 31), []);
  // Past runs of the same role stay alongside newer ones, newest first.
  const two = runsLedger([run(5, "implementer", "old", "recorded", "2026-01-01T00:00:00Z"), run(5, "implementer", "new", "recorded", "2026-02-01T00:00:00Z")]);
  assert.deepEqual(issueAgents(two, 5).map((a) => a.id), ["new", "old"]);
});

const snap = (id: string, over: Partial<PaseoAgentInfo> = {}): PaseoAgentInfo => ({
  id, provider: "claude", model: "opus", status: "idle", requiresAttention: false, attentionReason: null, createdAt: "2026-12-04T08:00:00Z", labels: {}, ...over,
});

test("card: Paseo snapshots win, labelled agents join, rings first, supervisor as the fallback target", () => {
  const ledger = [
    { id: "a1", role: "implementer", status: "idle" as const, since: "2026-12-04T11:00:00Z", provider: "agy:gemini" },
    { id: "v1", role: "verifier", status: "running" as const, since: "2026-12-04T12:00:00Z", provider: "codex" },
  ];
  const snapshots = new Map([
    ["a1", snap("a1", { provider: "claude", status: "running" })],
    ["pl", snap("pl", { requiresAttention: true, attentionReason: "permission", labels: { "apm.repo": "acme/widgets", "apm.issue": "28", "apm.role": "planner" } })],
    ["other", snap("other", { labels: { "apm.repo": "acme/widgets", "apm.issue": "29", "apm.role": "lander" } })],
    // The same number in another repository is not this card's.
    ["elsewhere", snap("elsewhere", { labels: { "apm.repo": "acme/api", "apm.issue": "28", "apm.role": "merger" } })],
    ["ov", snap("ov")],
  ]);
  const list = cardAgents({ repo: "Acme/Widgets", number: 28, ledger, snapshots, supervisor: "ov" });
  assert.deepEqual(list.map((a) => [a.id, a.role, a.provider, a.status, a.open]), [
    ["pl", "planner", "claude", "attention", "self"],
    ["a1", "implementer", "claude", "running", "self"], // the snapshot's provider and status
    ["v1", "verifier", "codex", "running", "supervisor"], // no snapshot: the ledger, opened through the supervisor
  ]);
  assert.equal(list[1].name, agentName("a1"));
  // Without a resolvable supervisor, a subagent cannot be opened.
  const lone = cardAgents({ repo: "acme/widgets", number: 28, ledger: [ledger[1]], snapshots: new Map(), supervisor: "ov" });
  assert.equal(lone[0].open, null);
  assert.equal(agentLabel(lone[0], "#28", false), `${lone[0].name}, codex verifier for #28, running, no Paseo conversation`);
  assert.equal(agentLabel(list[1], "#28", true), `Open ${list[1].name}, claude implementer for #28, running`);
  assert.equal(agentLabel(list[2], "#28", true), `Open the supervisor's conversation for ${list[2].name}, codex verifier for #28, running`);
  assert.equal(rowLabel(list.slice(0, 1), "#28"), `Agents on #28: ${list[0].name} planner needs input. Open`);
});

test("ledger: time order ignores precision; the provider survives either order", () => {
  // The same second, written with and without milliseconds: the later run wins, not the string order.
  const tie = runsLedger([run(28, "implementer", "a1", "running", "2026-12-04T10:00:05Z"), run(28, "implementer", "a1", "recorded", "2026-12-04T10:00:05.300Z")]);
  assert.equal(issueAgents(tie, 28)[0].status, "idle");
  // The newer entry has no provider: it takes the older one's.
  const order = runsLedger([run(28, "implementer", "a1", "running", "2026-12-04T11:00:00Z"), run(28, "implementer", "a1", "recorded", "2026-12-04T10:00:00Z", "agy:gemini")]);
  assert.deepEqual(issueAgents(order, 28).map((a) => [a.status, a.provider]), [["running", "agy:gemini"]]);
});

test("card: a clash suffix stays with its agent when statuses change; an errored snapshot needs input", () => {
  // Find two ids with the same name.
  const seen = new Map<string, string>();
  let pair: [string, string] | null = null;
  for (let i = 0; !pair; i++) {
    const id = `id${i}`, n = agentName(id);
    if (seen.has(n)) pair = [seen.get(n)!, id];
    else seen.set(n, id);
  }
  const [x, y] = pair;
  const at = (xs: "running" | "idle", ys: "running" | "idle") => cardAgents({
    repo: "a/b", number: 1, supervisor: null, snapshots: new Map(),
    ledger: [{ id: x, role: "implementer", status: xs, since: null, provider: null }, { id: y, role: "verifier", status: ys, since: null, provider: null }],
  });
  const nameOf = (list: ReturnType<typeof at>, id: string) => list.find((a) => a.id === id)!.name;
  assert.equal(nameOf(at("idle", "running"), x), nameOf(at("running", "idle"), x));
  assert.notEqual(nameOf(at("idle", "running"), x), nameOf(at("idle", "running"), y));
  const err = cardAgents({ repo: "a/b", number: 1, supervisor: null, ledger: [{ id: "e", role: "reviewer", status: "idle", since: null, provider: null }], snapshots: new Map([["e", snap("e", { status: "error" })]]) });
  assert.equal(err[0].status, "attention");
});

test("card: up to three avatars, else two and a +N chip", () => {
  assert.deepEqual(visibleAgents([1, 2, 3]), { shown: [1, 2, 3], hidden: [] });
  assert.deepEqual(visibleAgents([1, 2, 3, 4]), { shown: [1, 2], hidden: [3, 4] });
});

test("card: past agents stay next to active ones; PR matches its own number and linked issues", () => {
  const ledger = [
    { id: "old-impl", role: "implementer", status: "idle" as const, since: "2026-12-04T09:00:00Z", provider: "claude" },
    { id: "cur-impl", role: "implementer", status: "running" as const, since: "2026-12-04T11:00:00Z", provider: "agy:gemini" },
  ];
  const snapshots = new Map([
    ["pr-ver", snap("pr-ver", { provider: "codex", status: "idle", labels: { "apm.repo": "acme/widgets", "apm.pr": "80", "apm.role": "verifier" } })],
    ["iss-plan", snap("iss-plan", { provider: "claude", status: "idle", labels: { "apm.repo": "acme/widgets", "apm.issue": "72", "apm.role": "planner" } })],
  ]);
  const list = cardAgents({ repo: "acme/widgets", number: 80, numbers: [80, 72], ledger, snapshots, supervisor: null });
  assert.deepEqual(list.map((a) => [a.id, a.role, a.status]), [
    ["cur-impl", "implementer", "running"],
    ["iss-plan", "planner", "idle"],
    ["old-impl", "implementer", "idle"],
    ["pr-ver", "verifier", "idle"],
  ]);
});

const writeRuns = (dir: string, runs: unknown[]) => {
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
  runs.forEach((r, i) => fs.writeFileSync(path.join(dir, "runs", `r${i}.json`), typeof r === "string" ? r : JSON.stringify(r)));
};

test("server: the run registry supplies the agents; agentsOf combines PR and linked issues; the supervisor agent", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    writeRuns(dir, RUNS);
    fs.writeFileSync(path.join(dir, "overseer.json"), JSON.stringify({ id: "o", seen: "2026-12-04T12:00:00Z", paseoAgentId: "ov", agent: { kind: "paseo", agentId: "eng-ov" } }));
    assert.equal(stateDirOf("acme/widgets", base), dir);
    assert.equal(stateDirOf("acme/other", base), null);
    const r = repoAgents("acme/widgets", base);
    // The engine's supervisor agent, not the claiming session.
    assert.equal(r.supervisor, "eng-ov");
    assert.deepEqual(agentsOf(r, 29), [{ id: "p1", role: "planner", status: "running", since: "2026-12-04T09:00:00Z", provider: null }]);
    assert.deepEqual(agentsOf(r, [30, 28]).map((a) => [a.id, a.role, a.status, a.provider]), [
      ["a1", "implementer", "idle", "agy:gemini"],
      ["v1", "verifier", "running", "claude"],
      ["v9", "verifier", "idle", null],
    ]);
    // The supervisor session file wins; a state not yet migrated still reads overseer.json.
    fs.writeFileSync(path.join(dir, "supervisor-session.json"), JSON.stringify({ id: "o", agent: { kind: "paseo", agentId: "sup" } }));
    assert.equal(repoAgents("acme/widgets", base).supervisor, "sup");
    fs.rmSync(path.join(dir, "supervisor-session.json"));
    assert.equal(repoAgents("acme/widgets", base).supervisor, "eng-ov");
    assert.deepEqual(repoAgents("acme/none", base), { ledger: [], supervisor: null });
    assert.equal(supervisorAgent({ seen: "2026-12-04T12:00:00Z", paseoAgentId: "ov" }), null);
    assert.equal(supervisorAgent(null), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});


test("server: the agents read the day layout: the index's days and the last two days, and an unmigrated top-level file", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    const put = (sub: string, file: string, r: unknown) => {
      fs.mkdirSync(path.join(dir, "runs", sub), { recursive: true });
      fs.writeFileSync(path.join(dir, "runs", sub, file), JSON.stringify(r));
    };
    const mk = (n: number, agent: string) => run(n, "planner", agent, "running", "2026-12-04T09:00:00Z");
    put("2026-11-01", "old-live.json", mk(41, "old-live"));
    put("2026-11-02", "old-done.json", run(42, "planner", "old-done", "recorded", "2026-11-02T09:00:00Z"));
    put("2026-12-05", "new.json", mk(43, "new"));
    put("2026-12-06", "newer.json", mk(44, "newer"));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ "old-live": "2026-11-01" }));
    fs.writeFileSync(path.join(dir, "runs", "legacy.json"), JSON.stringify(mk(45, "legacy")));
    const r = repoAgents("acme/widgets", base);
    const has = (n: number) => agentsOf(r, n).length;
    assert.deepEqual([41, 42, 43, 44, 45].map(has), [1, 0, 1, 1, 1]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("issue cards: lookup by #<issue>, Working shows active and past, other columns only when active", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    writeRuns(dir, [
      run(101, "implementer", "old1", "recorded", "2026-12-03T09:00:00Z", "claude"),
      run(101, "implementer", "cur1", "running", "2026-12-04T11:00:00Z", "agy:gemini"),
      run(102, "implementer", "done1", "recorded", "2026-12-04T10:00:00Z", "codex"),
    ]);
    fs.writeFileSync(path.join(dir, "overseer.json"), JSON.stringify({ id: "o", seen: "2026-12-04T11:20:00Z", agent: { kind: "paseo", agentId: "ov" } }));

    const r = repoAgents("acme/widgets", base);
    const snapshots = new Map([["ov", snap("ov")]]);

    // Issue 101 has a running agent and a past one.
    const activeIssue = cardAgents({ repo: "acme/widgets", number: 101, ledger: agentsOf(r, 101), snapshots, supervisor: r.supervisor });
    assert.deepEqual(activeIssue.map((a) => [a.id, a.status, a.provider, a.open]), [
      ["cur1", "running", "agy", "supervisor"],
      ["old1", "idle", "claude", "supervisor"],
    ]);
    assert.deepEqual(issueCardAgents(activeIssue, true).map((a) => a.id), ["cur1", "old1"]);
    assert.deepEqual(issueCardAgents(activeIssue, false).map((a) => a.id), ["cur1", "old1"]);

    // Issue 102 has only an idle (past) agent: shown in Working, hidden in other columns.
    const idleIssue = cardAgents({ repo: "acme/widgets", number: 102, ledger: agentsOf(r, 102), snapshots, supervisor: r.supervisor });
    assert.deepEqual(idleIssue.map((a) => [a.id, a.status]), [["done1", "idle"]]);
    assert.deepEqual(issueCardAgents(idleIssue, true).map((a) => a.id), ["done1"]);
    assert.deepEqual(issueCardAgents(idleIssue, false), []);

    // Issue 103 has no agents in the ledger or Paseo: hidden everywhere.
    const emptyIssue = cardAgents({ repo: "acme/widgets", number: 103, ledger: agentsOf(r, 103), snapshots, supervisor: r.supervisor });
    assert.deepEqual(emptyIssue, []);
    assert.deepEqual(issueCardAgents(emptyIssue, true), []);
    assert.deepEqual(issueCardAgents(emptyIssue, false), []);

    // An attention (needs input) Paseo agent outside Working still shows the card's agents.
    const attnSnap = new Map([["att1", snap("att1", { requiresAttention: true, attentionReason: "permission", labels: { "apm.repo": "acme/widgets", "apm.issue": "102", "apm.role": "verifier" } })]]);
    const attnIssue = cardAgents({ repo: "acme/widgets", number: 102, ledger: agentsOf(r, 102), snapshots: attnSnap, supervisor: null });
    assert.deepEqual(issueCardAgents(attnIssue, false).map((a) => [a.id, a.status]), [["att1", "attention"], ["done1", "idle"]]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("profileAction: own conversation, the supervisor's, or nothing", () => {
  assert.deepEqual(profileAction({ open: "self" }, true), { kind: "open", label: "Open conversation", note: null });
  const sub = profileAction({ open: "supervisor" }, true);
  assert.equal(sub.kind === "open" && sub.label, "Open supervisor conversation");
  assert.equal(profileAction({ open: null }, false).kind, "none");
  assert.match(profileAction({ open: null }, false).note ?? "", /archived or gone/);
  assert.equal(profileAction({ open: "self" }, false).kind, "none");
});

test("mergedLocalOf reads the row facts of `merged` events of the named days only, and skips torn lines and bad days (#2484)", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-merged-"));
  try {
    assert.deepEqual(mergedLocalOf("acme/widgets", ["2026-12-24"], base), [], "no state directory");
    const events = path.join(base, "acme-widgets", "events");
    fs.mkdirSync(events, { recursive: true });
    fs.writeFileSync(path.join(events, "2026-12-24.jsonl"), [
      JSON.stringify({ kind: "merged", pr: 7, priority: "P1", epic: true, rework: 2 }),
      JSON.stringify({ kind: "merged", pr: 6 }),
      JSON.stringify({ kind: "run", pr: 5, priority: "P0" }),
      "{ torn merged",
    ].join("\n"));
    fs.writeFileSync(path.join(events, "2026-12-23.jsonl"), JSON.stringify({ kind: "merged", pr: 4, priority: "P2" }));
    assert.deepEqual(mergedLocalOf("Acme/Widgets", ["2026-12-24", "../escape", "2026-12-26"], base), [{ pr: 7, priority: "P1", epic: true, rework: 2 }, { pr: 6 }]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("engineRecordsOf reads the implementer bindings, reviewer records and stalls from the state directory", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-records-"));
  try {
    assert.deepEqual(engineRecordsOf("acme/widgets", base), { bindings: new Map(), reviews: new Map(), stalls: [], runWaits: new Map(), mergeQueue: null, queued: [], runs: [] });
    const dir = path.join(base, "acme-widgets");
    fs.mkdirSync(path.join(dir, "implementers"), { recursive: true });
    fs.mkdirSync(path.join(dir, "reviews"));
    fs.writeFileSync(path.join(dir, "implementers", "12.json"), JSON.stringify({ v: 1, issue: 12, handovers: 1 }));
    fs.writeFileSync(path.join(dir, "implementers", "13.json"), "{");
    fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({ v: 1, pr: 30, planned: 1, slots: [] }));
    fs.writeFileSync(path.join(dir, "stalls.json"), JSON.stringify({ v: 1, stalls: [{ key: "implementer:12", issue: 12, reason: "r" }] }));
    const r = engineRecordsOf("Acme/Widgets", base);
    assert.deepEqual([...r.bindings.keys()], [12]);
    assert.deepEqual([...r.reviews.keys()], [30]);
    assert.equal(r.stalls.length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});


test("engineRecordsOf keeps parsed bindings, reviews and top-level files until they change or go", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-records-warm-"));
  try {
    const dir = path.join(base, "acme-widgets");
    fs.mkdirSync(path.join(dir, "implementers"), { recursive: true });
    fs.mkdirSync(path.join(dir, "reviews"));
    const put = (rel: string, v: unknown, sec = 1_700_000_000) => {
      const f = path.join(dir, rel);
      fs.writeFileSync(f, JSON.stringify(v));
      fs.utimesSync(f, sec, sec);
    };
    put("implementers/12.json", { v: 1, issue: 12, handovers: 1 });
    put("reviews/pr-30.json", { v: 1, pr: 30, planned: 1, slots: [] });
    put("stalls.json", { v: 1, stalls: [{ key: "k", issue: 12, reason: "r" }] });
    put("merge-queue.json", { prs: [] });
    put("queue.json", []);
    const a = engineRecordsOf("acme/widgets", base);
    const b = engineRecordsOf("acme/widgets", base);
    assert.equal(b.bindings.get(12), a.bindings.get(12));
    assert.equal(b.reviews.get(30), a.reviews.get(30));
    assert.equal(b.stalls, a.stalls);
    assert.equal(b.mergeQueue, a.mergeQueue);
    // A changed file (new size and time) is read again.
    put("reviews/pr-30.json", { v: 1, pr: 30, planned: 2, slots: [] }, 1_700_000_100);
    put("implementers/12.json", { v: 1, issue: 12, handovers: 5 }, 1_700_000_100);
    const c = engineRecordsOf("acme/widgets", base);
    assert.equal((c.reviews.get(30) as { planned?: number }).planned, 2);
    assert.equal((c.bindings.get(12) as { handovers?: number }).handovers, 5);
    // A removed file is gone; a new file of the same name is read whatever its size and time.
    fs.rmSync(path.join(dir, "reviews", "pr-30.json"));
    assert.equal(engineRecordsOf("acme/widgets", base).reviews.size, 0);
    put("reviews/pr-30.json", { v: 1, pr: 30, planned: 9, slots: [] }, 1_700_000_100);
    assert.equal((engineRecordsOf("acme/widgets", base).reviews.get(30) as { planned?: number }).planned, 9);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("run records are parsed again only when their file changed; added, changed and removed records show in the next read", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-records-cache-"));
  try {
    const dir = path.join(base, "acme-widgets");
    const runs = path.join(dir, "runs");
    fs.mkdirSync(runs, { recursive: true });
    const file = (n: string) => path.join(runs, n);
    // Fixed times (whole seconds), so a rewrite can keep the exact time the cache saw.
    const stamp = (n: string, sec: number) => fs.utimesSync(file(n), sec, sec);
    const put = (n: string, v: unknown, sec = 1_700_000_000) => { fs.writeFileSync(file(n), typeof v === "string" ? v : JSON.stringify(v)); stamp(n, sec); };
    const ids = () => engineRecordsOf("acme/widgets", base).runs.map((r) => (r as { id?: string }).id).sort();
    put("a.json", { id: "a1", state: "running" });
    put("b.json", { id: "b1", state: "running" });
    assert.deepEqual(ids(), ["a1", "b1"]);
    // Same size and modification time, other content: a file that was parsed again would show "a2".
    put("a.json", { id: "a2", state: "running" });
    assert.deepEqual(ids(), ["a1", "b1"]);
    // A changed file (new size and time) is parsed again, and so are an added and a removed one.
    put("a.json", { id: "a22", state: "running" }, 1_700_000_100);
    put("c.json", { id: "c1", state: "running" });
    fs.rmSync(file("b.json"));
    assert.deepEqual(ids(), ["a22", "c1"]);
    // A removed file's entry is dropped: a new file under the same name is read, whatever its size and time.
    fs.rmSync(file("c.json"));
    assert.deepEqual(ids(), ["a22"]);
    put("c.json", { id: "c2", state: "running" });
    assert.deepEqual(ids(), ["a22", "c2"]);
    // A half-written record is not kept: once complete it shows, even at the same time.
    put("d.json", "{");
    assert.deepEqual(ids(), ["a22", "c2"]);
    put("d.json", { id: "d1", state: "running" });
    assert.deepEqual(ids(), ["a22", "c2", "d1"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("board reads the index and the card facts without opening other day files", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-card-facts-"));
  try {
    const dir = path.join(base, "acme-widgets");
    const day = "2026-12-06";
    fs.mkdirSync(path.join(dir, "runs", day), { recursive: true });
    const live = { v: 2, run: "live1", ref: { issue: 12, pr: null }, role: "implementer", state: "running", backend: { agentId: "live-agent" }, provider: "claude", times: { admitted: "2026-12-06T09:00:00Z", updated: "2026-12-06T09:00:00Z" } };
    fs.writeFileSync(path.join(dir, "runs", day, "live1.json"), JSON.stringify(live));
    // A non-indexed run file in the same folder: the facts path never opens it.
    fs.writeFileSync(path.join(dir, "runs", day, "decoy.json"), JSON.stringify({ v: 2, run: "decoy", state: "running" }));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ live1: day }));
    const facts = {
      v: 1,
      at: new Date().toISOString(),
      runs: [{ v: 2, run: "done1", ref: { issue: 12, pr: null }, role: "implementer", state: "recorded", backend: { agentId: "old-agent" }, provider: "codex", times: { admitted: "2026-12-05T09:00:00Z", updated: "2026-12-05T10:00:00Z" } }],
    };
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify(facts));
    const opened: string[] = [];
    const real = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (f: unknown, ...rest: unknown[]) => {
      if (typeof f === "string" && f.includes("decoy.json")) throw new Error("non-indexed run file was read");
      if (typeof f === "string") opened.push(f);
      return (real as typeof fs.readFileSync)(f as string, ...(rest as [object]));
    });
    const r = repoAgents("acme/widgets", base);
    assert.deepEqual(agentsOf(r, 12).map((a) => a.id).sort(), ["live-agent", "old-agent"]);
    assert.ok(!opened.some((f) => f.includes("decoy.json")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("board keeps an old live run, a routed verifier result and its wait from the facts", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-card-facts-"));
  try {
    const dir = path.join(base, "acme-widgets");
    const oldDay = "2026-11-01";
    fs.mkdirSync(path.join(dir, "runs", oldDay), { recursive: true });
    const live = { v: 2, run: "old-live", ref: { issue: 12, pr: null }, role: "implementer", state: "running", backend: { agentId: "old-live-agent" }, provider: "claude", times: { admitted: "2026-11-01T09:00:00Z", updated: "2026-11-01T09:00:00Z" } };
    fs.writeFileSync(path.join(dir, "runs", oldDay, "old-live.json"), JSON.stringify(live));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ "old-live": oldDay }));
    const head = "a".repeat(40);
    const facts = {
      v: 1,
      at: new Date().toISOString(),
      runs: [
        { v: 2, run: "archived", ref: { issue: 12, pr: null }, role: "implementer", state: "recorded", backend: { agentId: "archived-agent" }, provider: "codex", times: { admitted: "2026-12-05T09:00:00Z", updated: "2026-12-05T10:00:00Z" } },
        { v: 2, run: "ver1", ref: { issue: 12, pr: 30 }, role: "verifier", state: "recorded", backend: null, provider: "claude", targetHead: head, result: { status: "pass", head }, wait: null, routed: { next: "none" }, reconciliation: { status: "ok" }, times: { admitted: "2026-12-06T09:00:00Z", updated: "2026-12-06T09:30:00Z" } },
        { v: 2, run: "ver-wait", ref: { issue: null, pr: 30 }, role: "verifier", state: "running", backend: null, provider: "claude", wait: { head }, times: { admitted: "2026-12-06T09:00:00Z", updated: "2026-12-06T09:10:00Z" } },
      ],
    };
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify(facts));
    const ledger = repoAgents("acme/widgets", base);
    assert.deepEqual(agentsOf(ledger, [12, 30]).map((a) => a.id).sort(), ["archived-agent", "old-live-agent"]);
    const records = engineRecordsOf("acme/widgets", base);
    assert.ok(records.runs.some((r) => (r as { run?: string }).run === "old-live"), "an old live run still shows");
    assert.ok(records.runs.some((r) => (r as { run?: string }).run === "ver1"), "a routed verifier result still shows");
    assert.deepEqual(records.runWaits.get(30)?.map((w) => w.role), ["verifier"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a merge tie keeps the live indexed record, not the facts row", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-card-facts-"));
  try {
    const dir = path.join(base, "acme-widgets");
    const day = "2026-12-06";
    fs.mkdirSync(path.join(dir, "runs", day), { recursive: true });
    const updated = "2026-12-06T09:30:00Z";
    // The indexed record was updated after the tick wrote facts, within the same millisecond.
    fs.writeFileSync(path.join(dir, "runs", day, "tie.json"), JSON.stringify({ v: 2, run: "tie", ref: { issue: 12, pr: null }, role: "implementer", state: "running", backend: { agentId: "live-agent" }, provider: "claude", times: { admitted: "2026-12-06T09:00:00Z", updated } }));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ tie: day }));
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({
      v: 1,
      at: new Date().toISOString(),
      runs: [{ v: 2, run: "tie", ref: { issue: 12, pr: null }, role: "implementer", state: "recorded", backend: { agentId: "old-agent" }, provider: "codex", times: { admitted: "2026-12-06T09:00:00Z", updated } }],
    }));
    const records = engineRecordsOf("acme/widgets", base);
    assert.equal(records.runs.length, 1);
    assert.equal((records.runs[0] as { state?: string }).state, "running");
    assert.deepEqual(agentsOf(repoAgents("acme/widgets", base), 12).map((a) => a.id), ["live-agent"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("board uses the bounded scan when the facts are missing, invalid, stale, of another version or newer than the build", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-card-facts-"));
  try {
    const dir = path.join(base, "acme-widgets");
    const day = "2026-12-06";
    fs.mkdirSync(path.join(dir, "runs", day), { recursive: true });
    const rec = (run: string, agent: string) => ({ v: 2, run, ref: { issue: 12, pr: null }, role: "implementer", state: "recorded", backend: { agentId: agent }, provider: "claude", times: { admitted: `${day}T09:00:00Z`, updated: `${day}T09:00:00Z` } });
    fs.writeFileSync(path.join(dir, "runs", day, "a.json"), JSON.stringify(rec("a", "agent-a")));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({}));
    const ids = () => agentsOf(repoAgents("acme/widgets", base), 12).map((a) => a.id).sort();
    assert.deepEqual(ids(), ["agent-a"]);
    assert.equal(cardFactsOf(dir), null);
    fs.writeFileSync(path.join(dir, "card-facts.json"), "{not json");
    assert.equal(cardFactsOf(dir), null);
    assert.deepEqual(ids(), ["agent-a"]);
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({ v: 2, at: new Date().toISOString(), runs: [] }));
    assert.equal(cardFactsOf(dir), null);
    assert.deepEqual(ids(), ["agent-a"]);
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({ v: 1, at: `${day}T10:00:00Z`, runs: [] }));
    assert.equal(cardFactsOf(dir), null);
    assert.deepEqual(ids(), ["agent-a"]);
    fs.writeFileSync(path.join(dir, "card-facts.json"), JSON.stringify({ v: 1, at: new Date().toISOString(), runs: [] }));
    assert.deepEqual(ids(), []);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ v: 9999 }));
    assert.deepEqual(ids(), ["agent-a"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
