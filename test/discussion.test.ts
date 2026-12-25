import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { discussDecision, type Decision, type Settings } from "../shared/contracts.ts";
import {
  buildDiscussionPrompt,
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
    assert.match(src, /useRpc\(discussDecision\)/);
    assert.match(src, /label=\{t\("needsYou\.decision\.startDiscussion"\)\}/);
    assert.match(src, /a11y=\{t\("needsYou\.decision\.startDiscussionFor", \{ id: d\.id \}\)\}/);
    // Start discussion uses a.act directly rather than send/answered.answer so the card stays open.
    assert.match(src, /a\.act\(`\$\{key\}:discuss`/);
    assert.match(src, /p\.openAgent!\(res\.agentId\)/);
    // Discussion errors are tracked separately from answered.fail and cleared on retry/success.
    assert.match(src, /const \[discussErrors, setDiscussErrors\]/);
    assert.match(src, /clearDiscussError\(key\)/);
    assert.match(src, /setDiscussErrors\(\(prev\) => \(\{ \.\.\.prev, \[key\]: m \}\)\)/);
    assert.doesNotMatch(src, /t\("needsYou\.decision\.discussionOpened"\),\s*\(m\) => answered\.fail/);
  });
});
