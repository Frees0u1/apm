import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ADJECTIVES, AGENT_COLORS, AGENT_ROLES, agentLabel, agentName, cardAgents, fnv1a, isAgentRole, issueAgents, issueCardAgents, itemAgents, namesFor, parseLedger, profileAction, providerOf, ROLE_ICON, ROLE_LABEL, rowLabel, SURNAMES, visibleAgents,
  type PaseoAgentInfo,
} from "../shared/agents.ts";
import { agentsOf, freshOverseer, MAX_ARCHIVES, mergeLockOf, repoAgents, stateDirOf } from "../server/agents.ts";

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
  assert.equal(providerOf("claude"), "claude");
  assert.equal(providerOf("agy:gemini"), "agy");
  assert.equal(providerOf("agy:claude-gpt"), "agy");
  assert.equal(providerOf("Codex"), "codex");
  assert.equal(providerOf("opencode"), "other");
  assert.equal(providerOf(null), "other");
});

test("palette: every shade reads on both card surfaces, and white reads on every shade", () => {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const [provider, roles] of Object.entries(AGENT_COLORS)) for (const [role, hex] of Object.entries(roles)) {
    for (const surface of ["#fafafa", "#1E2120"]) assert.ok(ratio(hex, surface) >= 3.1, `${provider} ${role} on ${surface}`);
    assert.ok(ratio(hex, "#ffffff") >= 3.5, `white on ${provider} ${role}`);
  }
  assert.ok(AGENT_ROLES.includes("deployer") && isAgentRole("deployer"));
  assert.equal(ROLE_LABEL.deployer, "Deployer");
  assert.equal(ROLE_ICON.deployer, "Rocket");
});

const LEDGER = [
  "28 implementer implement running 2026-12-04T10:00:00Z a1 provider:agy:gemini",
  "#28 implementer awaiting-approval -> verify · since 2026-12-04T11:00:00.000Z", // a report line: no id, inherits a1
  "#28 verifier pass -> land · since 2026-12-04T12:00:00.000Z · id:v1 · provider:claude",
  "#28 reviewer pass -> land · since 2026-12-04T12:00:00.000Z · id:r1", // not a board role
  "PR #30 verifier pass -> land · since 2026-12-04T12:00:00.000Z · id:v9", // keyed by a PR: parsed too
  "setup setup done -> none · since 2026-12-04T12:00:00.000Z · id:s1",
  "29 planner plan running 2026-12-04T09:00:00Z p1",
  "",
].join("\n");

test("ledger: both line shapes, PR lines, provider, id inheritance, running only while the claim is fresh", () => {
  const fresh = parseLedger(LEDGER, true);
  assert.deepEqual(fresh.map((a) => [a.issue, a.role, a.id, a.status, a.provider]), [
    [28, "implementer", "a1", "running", "agy:gemini"],
    [28, "implementer", "a1", "idle", null],
    [28, "verifier", "v1", "idle", "claude"],
    [30, "verifier", "v9", "idle", null],
    [29, "planner", "p1", "running", null],
  ]);
  assert.equal(parseLedger(LEDGER, false)[0].status, "idle"); // a crashed run does not keep its ring
  // The report replaced the dispatch line for a1 (newer), keeping the provider the dispatch line had.
  assert.deepEqual(issueAgents(fresh, 28).map((a) => [a.role, a.id, a.status, a.provider]), [
    ["implementer", "a1", "idle", "agy:gemini"],
    ["verifier", "v1", "idle", "claude"],
  ]);
  // itemAgents combines the PR number and its linked issue(s).
  assert.deepEqual(itemAgents(fresh, [30, 28]).map((a) => [a.role, a.id]), [
    ["implementer", "a1"],
    ["verifier", "v1"],
    ["verifier", "v9"],
  ]);
  // Past agents of the same role are kept alongside newer ones, newest first.
  const two = parseLedger("#5 implementer x -> y · since 2026-01-01T00:00:00Z · id:old\n#5 implementer x -> y · since 2026-02-01T00:00:00Z · id:new\n", false);
  assert.deepEqual(issueAgents(two, 5).map((a) => a.id), ["new", "old"]);
  assert.deepEqual(issueAgents(parseLedger("#6 lander x -> y · since 2026-01-01T00:00:00Z\n", false), 6), []); // no id: cannot be shown
});

const snap = (id: string, over: Partial<PaseoAgentInfo> = {}): PaseoAgentInfo => ({
  id, provider: "claude", model: "opus", status: "idle", requiresAttention: false, attentionReason: null, createdAt: "2026-12-04T08:00:00Z", labels: {}, ...over,
});

test("card: Paseo snapshots win, labelled agents join, rings first, overseer as the fallback target", () => {
  const ledger = [
    { id: "a1", role: "implementer", status: "idle" as const, since: "2026-12-04T11:00:00Z", provider: "agy:gemini" },
    { id: "v1", role: "verifier", status: "running" as const, since: "2026-12-04T12:00:00Z", provider: "codex" },
  ];
  const snapshots = new Map([
    ["a1", snap("a1", { provider: "claude", status: "running" })],
    ["pl", snap("pl", { requiresAttention: true, attentionReason: "permission", labels: { "apm.issue": "acme/widgets#28", "apm.role": "planner" } })],
    ["other", snap("other", { labels: { "apm.issue": "acme/widgets#29", "apm.role": "lander" } })],
    ["ov", snap("ov")],
  ]);
  const list = cardAgents({ repo: "Acme/Widgets", number: 28, ledger, snapshots, overseer: "ov" });
  assert.deepEqual(list.map((a) => [a.id, a.role, a.provider, a.status, a.open]), [
    ["pl", "planner", "claude", "attention", "self"],
    ["a1", "implementer", "claude", "running", "self"], // the snapshot's provider and status
    ["v1", "verifier", "codex", "running", "overseer"], // no snapshot: the ledger, opened through the overseer
  ]);
  assert.equal(list[1].name, agentName("a1"));
  // Without a resolvable overseer, a subagent cannot be opened.
  const lone = cardAgents({ repo: "acme/widgets", number: 28, ledger: [ledger[1]], snapshots: new Map(), overseer: "ov" });
  assert.equal(lone[0].open, null);
  assert.equal(agentLabel(lone[0], "#28", false), `${lone[0].name}, codex verifier for #28, running, no Paseo conversation`);
  assert.equal(agentLabel(list[1], "#28", true), `Open ${list[1].name}, claude implementer for #28, running`);
  assert.equal(agentLabel(list[2], "#28", true), `Open the overseer's conversation for ${list[2].name}, codex verifier for #28, running`);
  assert.equal(rowLabel(list.slice(0, 1), "#28"), `Agents on #28: ${list[0].name} planner needs input. Open`);
});

test("ledger: report start lines run while fresh; time order ignores precision; the provider survives either line order", () => {
  const started = parseLedger("#7 verifier running -> report · since 2026-12-04T10:00:00.000Z · id:v7 · provider:codex\n", true);
  assert.equal(started[0].status, "running");
  assert.equal(parseLedger("#7 verifier running -> report · since 2026-12-04T10:00:00.000Z · id:v7\n", false)[0].status, "idle");
  // A hand-written line may start with # too; the arrow tells the shapes apart. Offsets are times as well.
  assert.deepEqual(parseLedger("#8 lander land running 2026-12-05T10:00:00+08:00 l8\n", true).map((a) => [a.id, a.status, a.since]), [["l8", "running", "2026-12-05T10:00:00+08:00"]]);
  // The same second, written with and without milliseconds: the report (later) wins, not the string order.
  const tie = parseLedger("28 implementer implement running 2026-12-04T10:00:05Z a1\n#28 implementer awaiting-approval -> verify · since 2026-12-04T10:00:05.300Z · id:a1\n", true);
  assert.equal(issueAgents(tie, 28)[0].status, "idle");
  // The newer line comes first and has no provider: it takes the older line's.
  const order = parseLedger("28 implementer revise running 2026-12-04T11:00:00Z a1\n#28 implementer x -> y · since 2026-12-04T10:00:00.000Z · id:a1 · provider:agy:gemini\n", true);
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
    repo: "a/b", number: 1, overseer: null, snapshots: new Map(),
    ledger: [{ id: x, role: "implementer", status: xs, since: null, provider: null }, { id: y, role: "verifier", status: ys, since: null, provider: null }],
  });
  const nameOf = (list: ReturnType<typeof at>, id: string) => list.find((a) => a.id === id)!.name;
  assert.equal(nameOf(at("idle", "running"), x), nameOf(at("running", "idle"), x));
  assert.notEqual(nameOf(at("idle", "running"), x), nameOf(at("idle", "running"), y));
  const err = cardAgents({ repo: "a/b", number: 1, overseer: null, ledger: [{ id: "e", role: "lander", status: "idle", since: null, provider: null }], snapshots: new Map([["e", snap("e", { status: "error" })]]) });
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
    ["pr-ver", snap("pr-ver", { provider: "codex", status: "idle", labels: { "apm.pr": "acme/widgets#80", "apm.role": "verifier" } })],
    ["iss-plan", snap("iss-plan", { provider: "claude", status: "idle", labels: { "apm.issue": "acme/widgets#72", "apm.role": "planner" } })],
  ]);
  const list = cardAgents({ repo: "acme/widgets", number: 80, numbers: [80, 72], ledger, snapshots, overseer: null });
  assert.deepEqual(list.map((a) => [a.id, a.role, a.status]), [
    ["cur-impl", "implementer", "running"],
    ["iss-plan", "planner", "idle"],
    ["old-impl", "implementer", "idle"],
    ["pr-ver", "verifier", "idle"],
  ]);
});

test("server: archived previous/*/agents.md supplies past agents as idle; agentsOf combines PR and linked issues", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    const prev = path.join(dir, "previous", "2026-12-03T10-00-00Z");
    fs.mkdirSync(prev, { recursive: true });
    // Even if an archived overseer left a running line, archived entries are always idle.
    fs.writeFileSync(path.join(prev, "agents.md"), "#28 implementer running -> report · since 2026-12-03T09:00:00Z · id:old1 · provider:claude\n");
    fs.writeFileSync(path.join(dir, "agents.md"), LEDGER);
    const now = Date.parse("2026-12-04T12:30:00Z");
    fs.writeFileSync(path.join(dir, "overseer.json"), JSON.stringify({ id: "o", seen: "2026-12-04T12:00:00Z", paseoAgentId: "ov" }));
    assert.equal(stateDirOf("acme/widgets", base), dir);
    assert.equal(stateDirOf("acme/other", base), null);
    const r = repoAgents("acme/widgets", base, now);
    assert.equal(r.overseer, "ov");
    assert.deepEqual(agentsOf(r, 29), [{ id: "p1", role: "planner", status: "running", since: "2026-12-04T09:00:00Z", provider: null }]);
    // PR #30 linked to issue #28: includes past archived agent old1 (idle), current a1, v1, and PR #30's v9.
    assert.deepEqual(agentsOf(r, [30, 28]).map((a) => [a.id, a.role, a.status, a.provider]), [
      ["a1", "implementer", "idle", "agy:gemini"],
      ["old1", "implementer", "idle", "claude"],
      ["v1", "verifier", "idle", "claude"],
      ["v9", "verifier", "idle", null],
    ]);
    const stale = repoAgents("acme/widgets", base, now + 2 * 60 * 60_000);
    assert.equal(stale.overseer, null);
    assert.equal(agentsOf(stale, 29)[0].status, "idle");
    assert.deepEqual(repoAgents("acme/none", base, now), { ledger: [], overseer: null });
    assert.deepEqual(freshOverseer({ seen: "2026-12-04T12:00:00Z" }, now), { fresh: true, paseoAgentId: null });
    assert.deepEqual(freshOverseer(null, now), { fresh: false, paseoAgentId: null });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("server: only the newest MAX_ARCHIVES archived ledgers are read", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    for (let i = 0; i < MAX_ARCHIVES + 2; i++) {
      const prev = path.join(dir, "previous", `2026-01-${String(i + 1).padStart(2, "0")}`);
      fs.mkdirSync(prev, { recursive: true });
      fs.writeFileSync(path.join(prev, "agents.md"), `#5 implementer x -> y · since 2026-01-01T00:00:00Z · id:a${i}\n`);
    }
    const ids = repoAgents("acme/widgets", base).ledger.map((a) => a.id);
    assert.equal(ids.length, MAX_ARCHIVES);
    assert.ok(!ids.includes("a0") && !ids.includes("a1") && ids.includes(`a${MAX_ARCHIVES + 1}`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("issue cards: lookup by #<issue>, Working shows active and past, other columns only when active", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agents-"));
  try {
    const dir = path.join(base, "Acme-Widgets");
    const prev = path.join(dir, "previous", "2026-12-03T10-00-00Z");
    fs.mkdirSync(prev, { recursive: true });
    fs.writeFileSync(path.join(prev, "agents.md"), "#101 implementer awaiting-approval -> verify · since 2026-12-03T09:00:00Z · id:old1 · provider:claude\n");
    fs.writeFileSync(path.join(dir, "agents.md"), [
      "#101 implementer running -> report · since 2026-12-04T11:00:00Z · id:cur1 · provider:agy:gemini",
      "#102 implementer awaiting-approval -> verify · since 2026-12-04T10:00:00Z · id:done1 · provider:codex",
      "",
    ].join("\n"));
    const now = Date.parse("2026-12-04T11:30:00Z");
    fs.writeFileSync(path.join(dir, "overseer.json"), JSON.stringify({ id: "o", seen: "2026-12-04T11:20:00Z", paseoAgentId: "ov" }));

    const r = repoAgents("acme/widgets", base, now);
    const snapshots = new Map([["ov", snap("ov")]]);

    // Issue #101 has a running agent and an archived past agent.
    const activeIssue = cardAgents({ repo: "acme/widgets", number: 101, ledger: agentsOf(r, 101), snapshots, overseer: r.overseer });
    assert.deepEqual(activeIssue.map((a) => [a.id, a.status, a.provider, a.open]), [
      ["cur1", "running", "agy", "overseer"],
      ["old1", "idle", "claude", "overseer"],
    ]);
    assert.deepEqual(issueCardAgents(activeIssue, true).map((a) => a.id), ["cur1", "old1"]);
    assert.deepEqual(issueCardAgents(activeIssue, false).map((a) => a.id), ["cur1", "old1"]);

    // Issue #102 has only an idle (past) agent: shown in Working, hidden in other columns.
    const idleIssue = cardAgents({ repo: "acme/widgets", number: 102, ledger: agentsOf(r, 102), snapshots, overseer: r.overseer });
    assert.deepEqual(idleIssue.map((a) => [a.id, a.status]), [["done1", "idle"]]);
    assert.deepEqual(issueCardAgents(idleIssue, true).map((a) => a.id), ["done1"]);
    assert.deepEqual(issueCardAgents(idleIssue, false), []);

    // Issue #103 has no agents in the ledger or Paseo: hidden everywhere.
    const emptyIssue = cardAgents({ repo: "acme/widgets", number: 103, ledger: agentsOf(r, 103), snapshots, overseer: r.overseer });
    assert.deepEqual(emptyIssue, []);
    assert.deepEqual(issueCardAgents(emptyIssue, true), []);
    assert.deepEqual(issueCardAgents(emptyIssue, false), []);

    // An attention (needs input) Paseo agent outside Working still shows the card's agents.
    const attnSnap = new Map([["att1", snap("att1", { requiresAttention: true, attentionReason: "permission", labels: { "apm.issue": "acme/widgets#102", "apm.role": "verifier" } })]]);
    const attnIssue = cardAgents({ repo: "acme/widgets", number: 102, ledger: agentsOf(r, 102), snapshots: attnSnap, overseer: null });
    assert.deepEqual(issueCardAgents(attnIssue, false).map((a) => [a.id, a.status]), [["att1", "attention"], ["done1", "idle"]]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("profileAction: own conversation, the overseer's, or nothing", () => {
  assert.deepEqual(profileAction({ open: "self" }, true), { kind: "open", label: "Open conversation", note: null });
  const sub = profileAction({ open: "overseer" }, true);
  assert.equal(sub.kind === "open" && sub.label, "Open overseer conversation");
  assert.equal(profileAction({ open: null }, false).kind, "none");
  assert.match(profileAction({ open: null }, false).note ?? "", /archived or gone/);
  assert.equal(profileAction({ open: "self" }, false).kind, "none");
});

test("mergeLockOf reads the repository's merge-lock.json from its state directory", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-lock-"));
  try {
    assert.equal(mergeLockOf("acme/widgets", base), null);
    fs.mkdirSync(path.join(base, "acme-widgets"));
    assert.equal(mergeLockOf("acme/widgets", base), null);
    fs.writeFileSync(path.join(base, "acme-widgets", "merge-lock.json"), JSON.stringify({ pr: 5, fleet: true }));
    assert.deepEqual(mergeLockOf("Acme/Widgets", base), { pr: 5, fleet: true });
    fs.writeFileSync(path.join(base, "acme-widgets", "merge-lock.json"), "{");
    assert.equal(mergeLockOf("acme/widgets", base), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
