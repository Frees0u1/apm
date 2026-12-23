import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { createLightAgent, lightChoice, rankProviders } from "../server/drafting-agent.ts";

test("rankProviders: most headroom first, unknown neutral, near-full last, ties keep order", () => {
  assert.deepEqual(rankProviders([{ id: "a", usedPct: 95 }, { id: "b", usedPct: 70 }, { id: "c", usedPct: 10 }, { id: "d", usedPct: null }]), ["c", "d", "b", "a"]);
  assert.deepEqual(rankProviders([{ id: "x", usedPct: null }, { id: "y", usedPct: null }]), ["x", "y"]);
});

test("lightChoice: uses the provider's configured light tier and thinking, else default + low", () => {
  const m = [
    { id: "opus", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", aliases: ["haiku"], thinkingOptions: [{ id: "medium", label: "Medium" }, { id: "low", label: "Low" }] },
  ];
  assert.deepEqual([lightChoice(m, { model: "claude-haiku-5-5", thinking: "low" }).model?.id, lightChoice(m, { model: "claude-haiku-5-5", thinking: "low" }).thinking], ["claude-haiku-5-5", "low"]);
  assert.deepEqual([lightChoice(m, { model: "haiku", thinking: null }).model?.id, lightChoice(m, { model: "haiku", thinking: null }).thinking], ["claude-haiku-5-5", null]);
  assert.deepEqual([lightChoice([m[0]]).model?.id, lightChoice([m[0]]).thinking], ["opus", null]);
  assert.equal(lightChoice([]).model, undefined);
});

type FakeApiOpts = {
  available: { provider: string; available: boolean }[];
  modes?: Record<string, { id: string; colorTier?: string }[]>;
  usage?: { providerId: string; usedPct: number }[];
  models?: Record<string, { id: string; label: string; isDefault?: boolean; thinkingOptions?: { id: string; label: string }[] }[]>;
  onCreate?: (params: Record<string, unknown>) => Promise<PaseoAgentHandle>;
};

function fakeApi(opts: FakeApiOpts) {
  const created: Record<string, unknown>[] = [];
  const api = {
    providers: {
      listAvailable: async () => ({ providers: opts.available }),
      listModes: async (p: string) => ({ modes: opts.modes?.[p] ?? [{ id: "plan", colorTier: "planning" }] }),
      listUsage: async () => ({ providers: (opts.usage ?? []).map((u) => ({ providerId: u.providerId, windows: [{ usedPct: u.usedPct }] })) }),
      listModels: async (p: string) => ({ models: opts.models?.[p] ?? [{ id: `${p}-mini`, label: "Mini", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }] }] }),
    },
    agents: {
      create: async (params: Record<string, unknown>) => {
        created.push(params);
        if (opts.onCreate) return opts.onCreate(params);
        return { id: `agent-${created.length}` } as PaseoAgentHandle;
      },
    },
  } as unknown as Pick<PaseoApi, "agents" | "providers">;
  return { api, created };
}

test("createLightAgent: picks highest-headroom provider, omits absent create keys, and falls back on failure", async () => {
  const { api, created } = fakeApi({
    available: [{ provider: "claude", available: true }, { provider: "codex", available: true }],
    usage: [{ providerId: "claude", usedPct: 70 }, { providerId: "codex", usedPct: 10 }],
    onCreate: async (params) => {
      if ((params.config as { provider: string }).provider.startsWith("codex/")) throw new Error("codex quota");
      return { id: "claude-1" } as PaseoAgentHandle;
    },
  });
  const handle = await createLightAgent({
    api,
    noProviderError: "no provider",
    startFailedError: "start failed",
    create: { idempotencyKey: "k1", cwd: "/repo", prompt: "hi", title: "T" },
  });
  assert.equal(handle.id, "claude-1");
  assert.equal(created.length, 2);
  assert.deepEqual(created[0].config, { provider: "codex/codex-mini", modeId: "plan", thinkingOptionId: "low" });
  assert.deepEqual(created[1].config, { provider: "claude/claude-mini", modeId: "plan", thinkingOptionId: "low" });
  assert.equal("background" in created[1], false);
  assert.equal("outputSchema" in created[1], false);
});

test("createLightAgent: fails before calling lazy create when no safe/planning provider is available", async () => {
  const { api } = fakeApi({
    available: [{ provider: "claude", available: true }],
    modes: { claude: [{ id: "auto", colorTier: "danger" }] },
  });
  let createCalled = false;
  await assert.rejects(
    createLightAgent({
      api,
      noProviderError: "custom no-provider message",
      startFailedError: "start failed",
      create: async () => { createCalled = true; return { idempotencyKey: "k", cwd: "/repo", prompt: "p" }; },
    }),
    /custom no-provider message/,
  );
  assert.equal(createCalled, false);
});

test("createLightAgent: pinned provider tries alone, pinned model overrides light model, and non-Error falls back to startFailedError", async () => {
  const { api, created } = fakeApi({
    available: [{ provider: "claude", available: true }, { provider: "codex", available: true }],
    usage: [{ providerId: "claude", usedPct: 80 }, { providerId: "codex", usedPct: 5 }],
    onCreate: async () => { throw "string-failure"; },
  });
  await assert.rejects(
    createLightAgent({
      api,
      pinnedProvider: "claude",
      pinnedModel: { provider: "claude", model: "claude-opus" },
      noProviderError: "no provider",
      startFailedError: "custom start-failed message",
      create: { idempotencyKey: "k2", cwd: "/repo", prompt: "hi" },
    }),
    /custom start-failed message/,
  );
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].config, { provider: "claude/claude-opus", modeId: "plan" });
});
