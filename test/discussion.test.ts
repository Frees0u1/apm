import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { cardKindOf } from "../shared/card-kind.ts";
import { CARD_DISCUSS_KINDS, discussCard, discussDecision, type CardDiscussKind, type Decision, type Settings } from "../shared/contracts.ts";
import {
  buildDiscussionPrompt,
  buildMachineDiscussionPrompt,
  machineDiscussionIdempotencyKey,
  cardDiscussionIdempotencyKey,
  createDiscussion,
  DISCUSSION_META_KEY,
  discussionIdempotencyKey,
  type DiscussionDeps,
} from "../server/discussion.ts";
import { metaOf as intakeMetaOf } from "../server/intake.ts";

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    id: "dec-1248",
    kind: "ask",
    title: "Redesign decision cards",
    question: "Which storage layout should we use?",
    refused: null,
    facts: null,
    options: [
      {
        id: "A",
        label: "Inline JSON",
        effect: "Store choices inside the decision record.",
        pros: ["Single read", "Atomic updates"],
        cons: ["Larger payload"],
      },
      {
        id: "B",
        label: "Separate file",
        effect: "Store choices in a sidecar file.",
        pros: ["Smaller index"],
        cons: ["Two reads"],
      },
    ],
    ref: { issue: 1248, pr: 1299 },
    run: "run-abc",
    agentId: "worker-agent-1",
    at: "2026-12-21T10:00:00Z",
    context: { role: "implementer" },
    maintainerOnly: false,
    recommendation: { option: "A", why: "Keeps reads atomic.", by: "supervisor", at: "2026-12-21T10:01:00Z" },
    ...overrides,
  };
}

function makeSettings(): Settings {
  return {
    repos: ["Owner/Repo"],
    ghUser: "",
    ghPath: "",
    checkouts: {},
    requests: { provider: "", model: "" },
    webhook: { enabled: false, port: 0, secret: "", notify: false },
    theme: "system",
  } as unknown as Settings;
}

function makeFakeApi() {
  const created: Record<string, unknown>[] = [];
  const byKey = new Map<string, { id: string }>();
  let seq = 0;
  const api = {
    providers: {
      listAvailable: async () => ({
        providers: [{ provider: "claude", available: true }],
      }),
      listModes: async () => ({
        modes: [
          { id: "default", colorTier: "default" },
          { id: "plan", colorTier: "planning" },
        ],
      }),
      listUsage: async () => ({ providers: [] }),
      listModels: async () => ({
        models: [
          {
            id: "claude-sonnet",
            label: "Sonnet",
            isDefault: true,
            isSelectable: true,
            thinkingOptions: [{ id: "low", label: "Low" }],
          },
        ],
      }),
    },
    agents: {
      create: async (params: Record<string, unknown>) => {
        created.push(params);
        const key = String(params.idempotencyKey ?? "");
        const existing = byKey.get(key);
        if (existing) return existing;
        const handle = { id: `disc-agent-${++seq}` };
        byKey.set(key, handle);
        return handle;
      },
    },
  };
  return { api: api as unknown as Parameters<ReturnType<typeof createDiscussion>["start"]>[0], created };
}

describe("discussDecision RPC contract", () => {
  it("validates input and output schemas", () => {
    assert.equal(discussDecision.name, "apm.decision.discuss");
    assert.deepEqual(discussDecision.input.parse({ repo: "Owner/Repo", id: "dec-1" }), { repo: "Owner/Repo", id: "dec-1" });
    assert.throws(() => discussDecision.input.parse({ repo: "Owner/Repo", id: "" }));
    assert.deepEqual(discussDecision.output.parse({ ok: true, agentId: "ag-1" }), { ok: true, agentId: "ag-1" });
  });
});

describe("buildDiscussionPrompt", () => {
  it("includes question, choices, pros, cons, recommendation, and issue/PR numbers and titles", () => {
    const prompt = buildDiscussionPrompt({
      repo: "Owner/Repo",
      decision: makeDecision(),
      issueTitle: "Start a temporary discussion session",
      prTitle: "Add Start discussion to NeedsYou",
    });
    assert.match(prompt, /Owner\/Repo/);
    assert.match(prompt, /Issue: #1248 — Start a temporary discussion session/);
    assert.match(prompt, /PR: #1299 — Add Start discussion to NeedsYou/);
    assert.match(prompt, /Which storage layout should we use\?/);
    assert.match(prompt, /- A: Inline JSON \[Recommended\]/);
    assert.match(prompt, /Effect: Store choices inside the decision record\./);
    assert.match(prompt, /Pro: Single read/);
    assert.match(prompt, /Con: Larger payload/);
    assert.match(prompt, /- B: Separate file/);
    assert.match(prompt, /Recommendation \(supervisor\): A — Keeps reads atomic\./);
  });
});

describe("createDiscussion", () => {
  it("creates a safe/planning session with per-decision idempotencyKey and isolated metadata", async () => {
    const decision = makeDecision();
    const { api, created } = makeFakeApi();
    const fetchedTitles: number[][] = [];
    const deps: DiscussionDeps = {
      checkRepo: async () => {},
      checkoutOf: async () => "/tmp/repo",
      read: async () => ({ checkout: "/tmp/repo", panel: { decisions: [decision] }, error: null }),
      settings: async () => makeSettings(),
      snapshot: () => ({
        v: 1,
        repo: "Owner/Repo",
        at: "2026-12-21T10:00:00Z",
        issues: [{ number: 1248, title: "Issue from snapshot", body: "", labels: [], updated_at: "", items: [] }],
        prs: [],
      }),
      titles: async (_repo, nums) => {
        fetchedTitles.push(nums);
        return { 1299: "PR from GraphQL" };
      },
    };
    const discussion = createDiscussion(deps);

    const first = await discussion.start(api, "Owner/Repo", "dec-1248");
    const second = await discussion.start(api, "Owner/Repo", "dec-1248");

    assert.equal(first.ok, true);
    assert.equal(first.agentId, "disc-agent-1");
    // Second press reuses the same idempotency key and reopens the same session.
    assert.equal(second.agentId, "disc-agent-1");
    assert.equal(created.length, 2);
    assert.equal(created[0].idempotencyKey, discussionIdempotencyKey("Owner/Repo", "dec-1248"));
    assert.equal(created[1].idempotencyKey, "apm:discussion:owner/repo:dec-1248");

    // Only missing PR title was fetched via GraphQL; issue title came from snapshot.
    assert.deepEqual(fetchedTitles[0], [1299]);

    const params = created[0];
    assert.equal(params.cwd, "/tmp/repo");
    assert.equal((params.config as { modeId: string }).modeId, "plan");
    assert.equal("outputSchema" in params, false);
    assert.equal("background" in params, false);
    assert.match(String(params.prompt), /Issue: #1248 — Issue from snapshot/);
    assert.match(String(params.prompt), /PR: #1299 — PR from GraphQL/);

    // Isolation: no apm.run, apm.role, apm.request, or apm.repo metadata, so engine hooks and intake ignore it.
    const meta = params.metadata as Record<string, unknown>;
    assert.deepEqual(Object.keys(meta), [DISCUSSION_META_KEY]);
    assert.equal(typeof meta["apm.run"], "undefined");
    assert.equal(typeof meta["apm.role"], "undefined");
    assert.equal(typeof meta["apm.request"], "undefined");
    assert.equal(typeof meta["apm.repo"], "undefined");
    assert.equal(intakeMetaOf(meta), null);

    // Decision stays open and original worker binding is untouched.
    const after = await deps.read("Owner/Repo");
    assert.equal(after.panel?.decisions.length, 1);
    assert.equal(after.panel?.decisions[0].agentId, "worker-agent-1");
  });

  it("rejects when checkout is missing or decision is no longer open", async () => {
    const { api } = makeFakeApi();
    const baseDeps: DiscussionDeps = {
      checkRepo: async () => {},
      checkoutOf: async () => "/tmp/repo",
      read: async () => ({ checkout: "/tmp/repo", panel: { decisions: [] }, error: null }),
      settings: async () => makeSettings(),
      snapshot: () => null,
      titles: async () => ({}),
    };

    await assert.rejects(
      () => createDiscussion({ ...baseDeps, checkoutOf: async () => null }).start(api, "Owner/Repo", "dec-1"),
      /No checkout/,
    );
    await assert.rejects(
      () => createDiscussion(baseDeps).start(api, "Owner/Repo", "dec-1"),
      /no longer open/,
    );
  });
});

describe("NeedsYou Start discussion wiring", () => {
  it("wires discussDecision without dismissing the card and tracks discussion errors separately", () => {
    const src = readFileSync("client/NeedsYou.tsx", "utf8");
    const button = readFileSync("client/CardDiscussButton.tsx", "utf8");
    assert.match(src, /useRpc\(discussDecision\)/);
    assert.match(src, /useRpc\(discussCard\)/);
    // The decision card keeps its own RPC.
    assert.match(src, /start=\{\(\) => discuss\(\{ repo, id: d\.id \}\)\}/);
    assert.match(button, /label=\{t\("needsYou\.decision\.startDiscussion"\)\}/);
    assert.match(button, /a11y=\{t\("needsYou\.discuss\.startFor", \{ subject \}\)\}/);
    // A non-decision card sends the For you item key and its kind, never the repository-prefixed card key.
    assert.match(button, /p\.discussCard\(\{ repo: p\.repo, kind: p\.kind, key: p\.itemKey \}\)/);
    assert.match(src, /itemKey: it\.key, kind: cardKindOf\(it\)/);
    // Start discussion uses a.act directly rather than send/answered.answer so the card stays open.
    assert.match(button, /p\.a\.act\(`\$\{cardKey\}:discuss`/);
    assert.match(button, /openAgent\(res\.agentId\)/);
    // Discussion errors are tracked separately from answered.fail and cleared on retry/success.
    assert.match(src, /const \[discussErrors, setDiscussErrors\]/);
    assert.match(button, /p\.clearDiscussError\(cardKey\)/);
    assert.match(button, /p\.setDiscussErrors\(\(prev\) => \(\{ \.\.\.prev, \[cardKey\]: m \}\)\)/);
    assert.doesNotMatch(button, /answered\.fail/);
    // Every card kind renders the button and the error.
    assert.equal((src.match(/<CardDiscussButton /g) ?? []).length, 7);
    assert.equal((src.match(/<CardDiscussError /g) ?? []).length, 7);
    // The follow-up missing card shows both in the loaded list and in the notice states (loading, read error, no follow-up id).
    const missing = readFileSync("client/FollowUpMissingCard.tsx", "utf8");
    assert.equal((missing.match(/<CardDiscussButton p=\{p\}/g) ?? []).length, 2);
    assert.equal((missing.match(/<CardDiscussError p=\{p\}/g) ?? []).length, 2);
    assert.match(missing, /\{notice\(\)\}<CardDiscussError p=\{p\} \/>/);
  });

  it("uses a robot glyph that differs from the supervisor robot and the Bot icon", () => {
    const button = readFileSync("client/CardDiscussButton.tsx", "utf8");
    assert.match(button, /DISCUSS_ICON = "BotMessageSquare"/);
    // The agents line and the Engine panel use the plain `Bot` icon, and the supervisor robot is drawn, not an icon name.
    assert.match(readFileSync("client/Sidebar.tsx", "utf8"), /"Bot"/);
    assert.match(readFileSync("client/EnginePanel.tsx", "utf8"), /icon="Bot"/);
    assert.doesNotMatch(readFileSync("client/Robot.tsx", "utf8"), /BotMessageSquare/);
  });
});

// ---- apm.card.discuss ----
const ASK = { run: "run-1", request: "req-1", role: "implementer", provider: null, model: null, ref: { issue: 7, pr: 8 }, agentId: null, subject: "npm run build", rule: "default-ask", pattern: "npm run *", at: "2026-12-21T10:00:00Z" };
const REPORT = { at: "2026-12-21T09:00:00Z", status: "needs-attention", summary: "Two PRs stall.", needsYou: [], items: [], metrics: [], missing: [], changes: [], action: "Review #9", details: null };
const ENTRY = { pr: 9, issue: 5, title: "Hold PR", head: "bbb", approvedHead: "aaa", stage: "held", why: "Verifier needs you", clears: "after answer", needsYou: true };

function cards(): Record<string, unknown>[] {
  return [
    { key: "p:run-1:req-1", category: "approval", kind: "permission", ask: ASK },
    { key: "p:run-2:req-2", category: "question", kind: "permission", ask: { ...ASK, run: "run-2", request: "req-2", subject: null, pattern: null, kind: "question", question: { questions: [{ question: "Which port?", options: [{ label: "80", description: "Default" }, { label: "8080", description: null }], multiSelect: false, allowFreeText: true }] } } },
    { key: "p:run-3:req-3", category: "approval", kind: "permission", ask: { ...ASK, run: "run-3", request: "req-3", held: "intake-file", draft: { repo: "Owner/Repo", title: "New thing", type: "Bug", body: "Line one\nLine two" } } },
    { key: "d:fu-1", category: "run", kind: "decision", decision: makeDecision({ id: "fu-1", kind: "follow-up-missing", title: "Missing access", question: "Allow these?", ref: null, context: { followUp: "fu-1" } }) },
    { key: "d:dec-1248", category: "question", kind: "decision", decision: makeDecision() },
    { key: "pr:9", category: "pr", kind: "mergeHold", pr: 9, title: "Hold PR", reason: "Verifier needs you", entry: ENTRY },
    { key: "pr:10", category: "pr", kind: "pr", pr: 10, title: "Ready PR", reason: "Awaiting approval", code: "awaiting-approval", draft: false, issues: [4], updatedAt: null, hold: null },
    { key: "f:fu-2:2026-12-21T09:00:00Z", category: "followUp", kind: "followUp", followUp: { id: "fu-2", title: "Weekly check", subject: 12 }, report: REPORT },
  ];
}

function cardDeps(over: Partial<DiscussionDeps> = {}): DiscussionDeps {
  return {
    checkRepo: async () => {},
    checkoutOf: async () => "/tmp/repo",
    read: async () => ({ checkout: "/tmp/repo", panel: { decisions: [] }, error: null }),
    settings: async () => makeSettings(),
    snapshot: () => null,
    titles: async (_r, nums) => Object.fromEntries(nums.map((n) => [n, `Title ${n}`])),
    forYou: async () => ({ items: cards() as never, error: null }),
    explain: async (_r, role, command) => `explain ${role} ${command}`,
    missing: async () => [{ key: "git push", shape: "git push", pattern: "git push", grantable: true, count7d: 3, reason: "sandbox" }],
    ...over,
  };
}

describe("apm.card.discuss", () => {
  it("has the contract: kinds, input and output", () => {
    assert.equal(discussCard.name, "apm.card.discuss");
    assert.deepEqual(CARD_DISCUSS_KINDS, ["permission", "question", "intake", "followUpMissing", "mergeHold", "pr", "followUpReport", "decision"]);
    assert.deepEqual(discussCard.input.parse({ repo: "Owner/Repo", kind: "pr", key: "pr:10" }), { repo: "Owner/Repo", kind: "pr", key: "pr:10" });
    assert.throws(() => discussCard.input.parse({ repo: "Owner/Repo", kind: "other", key: "x" }));
    assert.throws(() => discussCard.input.parse({ repo: "Owner/Repo", kind: "pr", key: "" }));
    assert.deepEqual(discussCard.output.parse({ ok: true, agentId: "a" }), { ok: true, agentId: "a" });
  });

  it("tells the card kinds apart", () => {
    const kinds = cards().map((c) => cardKindOf(c as never));
    assert.deepEqual(kinds, ["permission", "question", "intake", "followUpMissing", "decision", "mergeHold", "pr", "followUpReport"]);
  });

  it("accepts the pair that the client sends for every kind: the item key and the shared kind", async () => {
    for (const card of cards()) {
      const { api, created } = makeFakeApi();
      const pair = { kind: cardKindOf(card as never), key: String(card.key) };
      assert.ok(discussCard.input.safeParse({ repo: "Owner/Repo", ...pair }).success, pair.kind);
      await createDiscussion(cardDeps()).startCard(api, "Owner/Repo", pair.kind, pair.key);
      assert.equal(created.length, 1, pair.kind);
      // The card key of the client has the repository in front of it: the server refuses it.
      await assert.rejects(() => createDiscussion(cardDeps()).startCard(api, "Owner/Repo", pair.kind, `Owner/Repo:${pair.key}`), /no longer open/, pair.kind);
    }
  });

  it("derives one key for one card, distinct keys for kinds, and the old key for a decision", () => {
    const a = cardDiscussionIdempotencyKey("Owner/Repo", "pr", "pr:9");
    assert.equal(a, cardDiscussionIdempotencyKey("Owner/Repo", "pr", "pr:9"));
    assert.equal(a, "apm:discussion:owner/repo:pr:pr:9");
    assert.notEqual(a, cardDiscussionIdempotencyKey("Owner/Repo", "mergeHold", "pr:9"));
    assert.equal(cardDiscussionIdempotencyKey("Owner/Repo", "decision", "d:dec-1"), discussionIdempotencyKey("Owner/Repo", "dec-1"));
  });

  it("builds a prompt with the facts of each kind and the linked titles", async () => {
    const want: [CardDiscussKind, string, RegExp[]][] = [
      ["permission", "p:run-1:req-1", [/Role: implementer/, /Command: npm run build/, /Rule: default-ask/, /explain implementer npm run build/, /Issue: #7 — Title 7/, /PR: #8 — Title 8/]],
      ["question", "p:run-2:req-2", [/Question: Which port\?/, /- 80: Default/, /- 8080/]],
      ["intake", "p:run-3:req-3", [/Held reason: intake-file/, /Title: New thing/, /Type: Bug/, /> Line two/]],
      ["followUpMissing", "d:fu-1", [/Follow-up: fu-1/, /Allow these\?/, /- git push \(can be allowed; 3 in 7 days\): sandbox/]],
      ["mergeHold", "pr:9", [/Hold reason: Verifier needs you/, /Approved head: aaa/, /Current head: bbb/, /PR: #9 — Hold PR/, /Issue: #5 — Title 5/]],
      ["pr", "pr:10", [/Reason code: awaiting-approval/, /Reason: Awaiting approval/, /PR: #10 — Ready PR/, /Issue: #4 — Title 4/]],
      ["followUpReport", "f:fu-2:2026-12-21T09:00:00Z", [/Follow-up: fu-2 — Weekly check/, /Report status: needs-attention/, /Two PRs stall\./, /Subject: #12 — Title 12/]],
      ["decision", "d:dec-1248", [/Which storage layout should we use\?/, /- A: Inline JSON \[Recommended\]/, /Issue: #1248/]],
    ];
    for (const [kind, key, patterns] of want) {
      const { api, created } = makeFakeApi();
      await createDiscussion(cardDeps()).startCard(api, "Owner/Repo", kind, key);
      const prompt = String(created[0].prompt);
      assert.match(prompt, /Do not edit files/, kind);
      for (const p of patterns) assert.match(prompt, p, `${kind}: ${p}`);
    }
  });

  it("reopens one session per card and shares the session of apm.decision.discuss", async () => {
    const { api, created } = makeFakeApi();
    const discussion = createDiscussion(cardDeps({ read: async () => ({ checkout: "/tmp/repo", panel: { decisions: [makeDecision()] }, error: null }) }));
    const first = await discussion.startCard(api, "Owner/Repo", "pr", "pr:10");
    const second = await discussion.startCard(api, "Owner/Repo", "pr", "pr:10");
    assert.equal(first.agentId, second.agentId);
    const viaCard = await discussion.startCard(api, "Owner/Repo", "decision", "d:dec-1248");
    const viaOld = await discussion.start(api, "Owner/Repo", "dec-1248");
    assert.equal(viaCard.agentId, viaOld.agentId);
    assert.equal(created.at(-1)!.idempotencyKey, created.at(-2)!.idempotencyKey);
  });

  it("makes a safe session with only the discussion metadata", async () => {
    const { api, created } = makeFakeApi();
    await createDiscussion(cardDeps()).startCard(api, "Owner/Repo", "permission", "p:run-1:req-1");
    const params = created[0];
    assert.equal(params.cwd, "/tmp/repo");
    assert.equal((params.config as { modeId: string }).modeId, "plan");
    assert.deepEqual(params.labels, { [DISCUSSION_META_KEY]: "Owner/Repo" });
    const meta = params.metadata as Record<string, unknown>;
    assert.deepEqual(Object.keys(meta), [DISCUSSION_META_KEY]);
    assert.deepEqual(meta[DISCUSSION_META_KEY], { repo: "Owner/Repo", kind: "permission", key: "p:run-1:req-1" });
    assert.equal(intakeMetaOf(meta), null);
  });

  it("refuses a card that is not listed, has another kind, or has no checkout", async () => {
    const { api } = makeFakeApi();
    const discussion = createDiscussion(cardDeps());
    await assert.rejects(() => discussion.startCard(api, "Owner/Repo", "pr", "pr:99"), /no longer open/);
    await assert.rejects(() => discussion.startCard(api, "Owner/Repo", "mergeHold", "pr:10"), /no longer open/);
    await assert.rejects(() => discussion.startCard(api, "Owner/Repo", "permission", "p:run-3:req-3"), /no longer open/);
    await assert.rejects(() => createDiscussion(cardDeps({ checkoutOf: async () => null })).startCard(api, "Owner/Repo", "pr", "pr:10"), /No checkout/);
  });

  it("still starts when the explain read fails, and never passes a dash command", async () => {
    const { api, created } = makeFakeApi();
    await createDiscussion(cardDeps({ explain: async () => { throw new Error("boom"); } })).startCard(api, "Owner/Repo", "permission", "p:run-1:req-1");
    assert.match(String(created[0].prompt), /The explain output is not available\./);
    const asked: string[] = [];
    const dash = cards().map((c) => (c.key === "p:run-1:req-1" ? { ...c, ask: { ...ASK, subject: "--version" } } : c));
    await createDiscussion(cardDeps({ forYou: async () => ({ items: dash as never, error: null }), explain: async (_r, _role, cmd) => { asked.push(cmd); return ""; } })).startCard(api, "Owner/Repo", "permission", "p:run-1:req-1");
    assert.deepEqual(asked, []);
  });

  it("explains only a shell command, never a tool label or the grant pattern", async () => {
    for (const [subject, rule] of [["Edit src/a.ts", "default-ask"], ["Read /x", "default-ask"], ["Skill foo", "needs:tool/Skill"], ["mcp srv/tool", "default-ask"], [null, "default-ask"]] as const) {
      const { api, created } = makeFakeApi();
      const items = cards().map((c) => (c.key === "p:run-1:req-1" ? { ...c, ask: { ...ASK, subject, rule } } : c));
      const asked: string[] = [];
      await createDiscussion(cardDeps({ forYou: async () => ({ items: items as never, error: null }), explain: async (_r, _role, cmd) => { asked.push(cmd); return "x"; } })).startCard(api, "Owner/Repo", "permission", "p:run-1:req-1");
      assert.deepEqual(asked, [], String(subject));
      assert.match(String(created[0].prompt), /The explain output is not available\./);
    }
  });

  it("opens a new session when the reason, head or approved head of a PR card changes", async () => {
    const keyFor = async (mutate: (c: Record<string, unknown>) => Record<string, unknown>) => {
      const { api, created } = makeFakeApi();
      await createDiscussion(cardDeps({ forYou: async () => ({ items: cards().map(mutate) as never, error: null }) })).startCard(api, "Owner/Repo", kind, key);
      return created[0].idempotencyKey;
    };
    let kind: CardDiscussKind = "pr";
    let key = "pr:10";
    const base = await keyFor((c) => c);
    assert.equal(await keyFor((c) => c), base);
    assert.notEqual(await keyFor((c) => (c.key === "pr:10" ? { ...c, code: "verify-failed", reason: "Verifier failed" } : c)), base);
    kind = "mergeHold";
    key = "pr:9";
    const hold = await keyFor((c) => c);
    assert.equal(await keyFor((c) => c), hold);
    assert.notEqual(await keyFor((c) => (c.key === "pr:9" ? { ...c, entry: { ...ENTRY, head: "ccc" } } : c)), hold);
    assert.notEqual(await keyFor((c) => (c.key === "pr:9" ? { ...c, entry: { ...ENTRY, approvedHead: "ddd" } } : c)), hold);
  });

  it("does not change apm.decision.discuss", () => {
    assert.deepEqual(discussDecision.input.parse({ repo: "Owner/Repo", id: "dec-1" }), { repo: "Owner/Repo", id: "dec-1" });
    assert.equal(discussionIdempotencyKey("Owner/Repo", "dec-1"), "apm:discussion:owner/repo:dec-1");
  });
});

describe("apm.machine.discuss", () => {
  const key = "quota:claude@2026-12-31T00:00:00Z";
  const held = () => ({
    decision: makeDecision({ id: "d-1", kind: "quota", title: "claude is at 95%", question: "Pause claude?", ref: null }),
    repos: [{ repo: "acme/one", id: "d-1" }, { repo: "acme/two", id: "d-5" }],
  });
  const home = path.join(mkdtempSync(path.join(os.tmpdir(), "apm-discuss-")), "discussions", "machine");
  const machineDeps = (over: Partial<DiscussionDeps> = {}): DiscussionDeps => ({
    ...cardDeps(),
    checkoutOf: async () => { throw new Error("a machine session reads no checkout"); },
    machineDecision: async (k) => (k === key ? held() : null),
    machineHome: () => home,
    ...over,
  });

  it("uses one idempotency key per decision key, an empty folder that it creates, and no engine metadata", async () => {
    const { api, created } = makeFakeApi();
    assert.equal(existsSync(home), false);
    const first = await createDiscussion(machineDeps()).startMachine(api, key);
    const second = await createDiscussion(machineDeps()).startMachine(api, key);
    assert.equal(first.agentId, second.agentId);
    assert.equal(created[0].idempotencyKey, `apm:discussion:machine:${key}:acme/one:d-1,acme/two:d-5`);
    assert.equal(created[0].idempotencyKey, machineDiscussionIdempotencyKey(key, held().repos));
    assert.equal(created[0].cwd, home);
    assert.equal(existsSync(home), true);
    assert.deepEqual(readdirSync(home), []);
    assert.equal((created[0].config as { modeId: string }).modeId, "plan");
    const meta = created[0].metadata as Record<string, unknown>;
    assert.deepEqual(Object.keys(meta), [DISCUSSION_META_KEY]);
    assert.deepEqual(meta[DISCUSSION_META_KEY], { machine: "true", key });
    assert.deepEqual(created[0].labels, { [DISCUSSION_META_KEY]: "machine" });
  });

  it("puts the question, options, recommendation, holders and the no-checkout line in the first message", async () => {
    const { api, created } = makeFakeApi();
    await createDiscussion(machineDeps()).startMachine(api, key);
    const prompt = String(created[0].prompt);
    assert.match(prompt, /Pause claude\?/);
    assert.match(prompt, /- A: Inline JSON \[Recommended\]/);
    assert.match(prompt, /Pro: Single read/);
    assert.match(prompt, /Recommendation \(supervisor\): A — Keeps reads atomic\./);
    assert.match(prompt, /- acme\/one \(d-1\)/);
    assert.match(prompt, /- acme\/two \(d-5\)/);
    assert.match(prompt, /no repository checkout/);
    assert.match(buildMachineDiscussionPrompt({ key, ...held() }), /Held by:/);
  });

  it("opens a new session when a new decision id holds the same machine key, and ignores the order of holders", async () => {
    const { api, created } = makeFakeApi();
    const reversed = { ...held(), repos: [...held().repos].reverse() };
    const next = { ...held(), repos: [{ repo: "acme/one", id: "d-9" }] };
    const a = await createDiscussion(machineDeps()).startMachine(api, key);
    const b = await createDiscussion(machineDeps({ machineDecision: async () => reversed })).startMachine(api, key);
    const c = await createDiscussion(machineDeps({ machineDecision: async () => next })).startMachine(api, key);
    assert.equal(a.agentId, b.agentId);
    assert.notEqual(a.agentId, c.agentId);
    assert.equal(created[2].idempotencyKey, `apm:discussion:machine:${key}:acme/one:d-9`);
  });

  it("passes on the read error of a repository instead of saying no longer open", async () => {
    const { api, created } = makeFakeApi();
    const deps = machineDeps({ machineDecision: async () => { throw new Error("acme/one: inbox read failed"); } });
    await assert.rejects(() => createDiscussion(deps).startMachine(api, key), /inbox read failed/);
    assert.equal(created.length, 0);
  });

  it("refuses a key that no repository holds", async () => {
    const { api, created } = makeFakeApi();
    await assert.rejects(() => createDiscussion(machineDeps()).startMachine(api, "quota:codex"), /no longer open/);
    assert.equal(created.length, 0);
  });
});
