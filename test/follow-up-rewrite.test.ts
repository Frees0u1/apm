// The AI rewrite of the Edit follow-up sheet: the RPC contract, the prompt context and the lifecycle of the light agent.
// Fake agent and fake Paseo API only: no real agent, no port.
import assert from "node:assert/strict";
import test from "node:test";
import { followUpRewrite } from "../shared/follow-up-edit-rpc.ts";
import type { Settings } from "../shared/contracts.ts";
import { buildRewritePrompt, createFollowUpRewrite, parseRewrite, USED_TOOL, type RewriteDeps, type RewriteInput } from "../server/follow-up-rewrite.ts";

const REPO = "acme/widgets";
const INPUT: RewriteInput = { repo: REPO, id: "fu-6", instruction: "Do not read the daemon log.", question: "Check the daemon log.", hints: ["Read ~/.paseo/daemon.log", "Use gh"], fromMissing: false };
const ANSWER = JSON.stringify({ question: "Check the tab open records.", hints: ["Use gh"] });

type Turn = { status: "idle" | "timeout" | "error" | "permission"; lastMessage?: string; error?: string; permissions?: { id: string; name: string; kind?: string; input?: Record<string, unknown> }[] };

function fakes(turns: Turn[], entries: unknown[] = [], status = "idle") {
  const created: Record<string, unknown>[] = [];
  const denied: unknown[] = [];
  let archived = 0;
  let reloaded = 0;
  const queue = [...turns];
  const handle = {
    id: "rw-1",
    status,
    reload: async () => { reloaded++; },
    pendingPermissions: [] as unknown[],
    waitForFinish: async () => {
      const t = queue.shift() ?? { status: "idle" as const };
      return { status: t.status, lastMessage: t.lastMessage, error: t.error, final: { pendingPermissions: t.permissions ?? [] } };
    },
    respondToPermission: async (r: unknown) => { denied.push(r); },
    timeline: { refetch: async () => ({ entries }) },
    archive: async () => { archived++; },
  };
  const api = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
      listModes: async () => ({ modes: [{ id: "plan", colorTier: "planning" }] }),
      listUsage: async () => ({ providers: [] }),
      listModels: async () => ({ models: [{ id: "light", label: "Light", isDefault: true, isSelectable: true, thinkingOptions: [{ id: "low", label: "Low" }] }] }),
    },
    agents: { create: async (p: Record<string, unknown>) => { created.push(p); return handle; } },
  };
  return { api: api as never, created, denied, archived: () => archived, reloaded: () => reloaded };
}

const settings = { requests: { provider: "", model: "" } } as unknown as Settings;
const items = [
  { key: "~/.paseo/daemon.log", grantable: false, reason: "Tier 0 guards ~/.paseo", sandboxNote: "The sandbox blocks this path" },
  { key: "gh pr list", grantable: true, reason: null },
];
const reports = { reports: [
  { at: "2026-12-28T10:00:00Z", status: "on-track", summary: "Old summary", missing: [] },
  { at: "2026-12-29T10:00:00Z", status: "needs-attention", summary: "Daemon log unreadable", missing: [{ what: "~/.paseo/daemon.log", reason: "denied", provider: "claude", source: "sandbox" }] },
] };

function deps(over: Partial<RewriteDeps> = {}): RewriteDeps {
  return {
    checkRepo: async () => {},
    checkoutOf: async () => "/checkout",
    settings: async () => settings,
    reports: async () => reports as never,
    missing: async () => ({ items }),
    timeoutMs: 50,
    ...over,
  };
}

test("The RPC takes the sheet text and returns text only", () => {
  assert.equal(followUpRewrite.name, "apm.follow-up.rewrite");
  const input = followUpRewrite.input.parse({ repo: REPO, id: "fu-1", instruction: "  shorten  ", question: "q", hints: [] });
  assert.equal(input.instruction, "shorten");
  assert.equal(input.fromMissing, false);
  assert.throws(() => followUpRewrite.input.parse({ repo: REPO, id: "fu-1", instruction: "   ", question: "q", hints: [] }));
  assert.throws(() => followUpRewrite.input.parse({ repo: REPO, id: "bad", instruction: "x", question: "q", hints: [] }));
  assert.deepEqual(followUpRewrite.output.parse({ question: "q", hints: ["h"] }), { question: "q", hints: ["h"] });
});

test("The prompt holds the instruction, the current text, the last report and the language rule", () => {
  const prompt = buildRewritePrompt({ instruction: "Shorten it.", question: "Long question", hints: ["a", "b"], summary: "All fine", missing: [], items: null });
  for (const part of ["Shorten it.", "Long question", "- a", "- b", "All fine", "Keep the language", "only with one JSON"]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.includes("grantable"));
});

test("From a follow-up-missing card, the agent gets each item with grantable, reason and sandboxNote, and the last report", async () => {
  const f = fakes([{ status: "idle", lastMessage: ANSWER }]);
  const seen: string[] = [];
  const rw = createFollowUpRewrite(deps({ missing: async (r, id) => { seen.push(`${r}:${id}`); return { items }; } }));
  await rw.rewrite(f.api, { ...INPUT, fromMissing: true });
  assert.deepEqual(seen, [`${REPO}:fu-6`]);
  const prompt = String(f.created[0].prompt);
  for (const part of ["~/.paseo/daemon.log", "grantable: no", "reason: Tier 0 guards ~/.paseo", "sandboxNote: The sandbox blocks this path", "gh pr list", "grantable: yes", "Daemon log unreadable", "denied"]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.includes("Old summary"), "only the newest report");
  assert.ok(prompt.includes("can stop asking"));
});

test("Without the card, the items are not read", async () => {
  const f = fakes([{ status: "idle", lastMessage: ANSWER }]);
  let read = 0;
  const rw = createFollowUpRewrite(deps({ missing: async () => { read++; return { items }; } }));
  await rw.rewrite(f.api, INPUT);
  assert.equal(read, 0);
  assert.ok(!String(f.created[0].prompt).includes("grantable"));
});

test("A proposal is text only; the agent starts in a safe mode with the light model and is archived", async () => {
  const f = fakes([{ status: "idle", lastMessage: ANSWER }]);
  const out = await createFollowUpRewrite(deps()).rewrite(f.api, INPUT);
  assert.deepEqual(out, { question: "Check the tab open records.", hints: ["Use gh"] });
  const c = f.created[0] as { config: { provider: string; modeId: string; thinkingOptionId?: string }; cwd: string; outputSchema: unknown };
  assert.equal(c.config.provider, "claude/light");
  assert.equal(c.config.modeId, "plan");
  assert.equal(c.config.thinkingOptionId, "low");
  assert.equal(c.cwd, "/checkout");
  assert.ok(c.outputSchema);
  assert.equal(f.archived(), 1);
});

test("The answer is read from the turn text, a fenced block, or the plan of a plan-mode exit", async () => {
  assert.deepEqual(parseRewrite(`Here:\n\`\`\`json\n${ANSWER}\n\`\`\``), { question: "Check the tab open records.", hints: ["Use gh"] });
  assert.equal(parseRewrite("not json"), null);
  assert.equal(parseRewrite(JSON.stringify({ question: "q" })), null);
  const f = fakes([
    { status: "permission", permissions: [{ id: "p1", name: "ExitPlanMode", kind: "plan", input: { plan: ANSWER } }] },
    { status: "idle" },
  ]);
  const out = await createFollowUpRewrite(deps()).rewrite(f.api, INPUT);
  assert.equal(out.question, "Check the tab open records.");
  assert.equal(f.denied.length, 1);
  assert.equal(f.archived(), 1);
});

test("A tool call fails the rewrite and the agent is archived", async () => {
  const viaPermission = fakes([{ status: "permission", permissions: [{ id: "p1", name: "Bash", input: {} }] }]);
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(viaPermission.api, INPUT), new RegExp(USED_TOOL));
  assert.equal(viaPermission.archived(), 1);
  const viaTimeline = fakes([{ status: "idle", lastMessage: ANSWER }], [{ turnId: "t1", item: { type: "tool_call", name: "Read" } }]);
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(viaTimeline.api, INPUT), new RegExp(USED_TOOL));
  assert.equal(viaTimeline.archived(), 1);
});

test("A timeout, an agent error and an answer that is not JSON fail the rewrite and archive the agent", async () => {
  for (const [turn, message] of [
    [{ status: "timeout" }, /did not answer/],
    [{ status: "error", error: "boom" }, /stopped: boom/],
    [{ status: "idle", lastMessage: "I cannot say." }, /not a question and hints/],
  ] as [Turn, RegExp][]) {
    const f = fakes([turn]);
    await assert.rejects(createFollowUpRewrite(deps()).rewrite(f.api, INPUT), message);
    assert.equal(f.archived(), 1);
  }
});

test("No light agent: no provider, no safe mode, or no checkout gives a clear reason and starts nothing", async () => {
  const none = fakes([]);
  (none.api as { providers: { listAvailable(): Promise<unknown> } }).providers.listAvailable = async () => ({ providers: [] });
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(none.api, INPUT), /No agent on this host can rewrite without tools/);
  assert.equal(none.created.length, 0);
  const refused = fakes([]);
  (refused.api as { agents: { create(): Promise<unknown> } }).agents.create = async () => { throw new Error("out of quota"); };
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(refused.api, INPUT), /out of quota/);
  const noCheckout = fakes([]);
  await assert.rejects(createFollowUpRewrite(deps({ checkoutOf: async () => null })).rewrite(noCheckout.api, INPUT), /No checkout of acme\/widgets/);
  assert.equal(noCheckout.created.length, 0);
});

test("A failed read of the last report does not stop the rewrite", async () => {
  const f = fakes([{ status: "idle", lastMessage: ANSWER }]);
  await createFollowUpRewrite(deps({ reports: async () => { throw new Error("inbox down"); } })).rewrite(f.api, INPUT);
  assert.ok(!String(f.created[0].prompt).includes("Summary of the last report"));
});

test("Blank hints are dropped from the proposal", async () => {
  const f = fakes([{ status: "idle", lastMessage: JSON.stringify({ question: "q", hints: [" a ", "", "  "] }) }]);
  assert.deepEqual(await createFollowUpRewrite(deps()).rewrite(f.api, INPUT), { question: "q", hints: ["a"] });
});

test("A hint with a line break splits into lines, so a flag on a later line is checked by the sheet", async () => {
  const f = fakes([{ status: "idle", lastMessage: JSON.stringify({ question: "q", hints: ["Use gh\r\n--json", "b"] }) }]);
  assert.deepEqual(await createFollowUpRewrite(deps()).rewrite(f.api, INPUT), { question: "q", hints: ["Use gh", "--json", "b"] });
});

test("A failed read of the card items does not stop the rewrite", async () => {
  const f = fakes([{ status: "idle", lastMessage: ANSWER }]);
  const out = await createFollowUpRewrite(deps({ missing: async () => { throw new Error("no follow-up missing in this kit"); } })).rewrite(f.api, { ...INPUT, fromMissing: true });
  assert.equal(out.question, "Check the tab open records.");
  assert.ok(!String(f.created[0].prompt).includes("grantable"));
});

test("A tool request after the plan exit is refused with an interrupt before the rewrite fails", async () => {
  const f = fakes([
    { status: "permission", permissions: [{ id: "p1", name: "ExitPlanMode", kind: "plan", input: {} }] },
    { status: "permission", permissions: [{ id: "p2", name: "Bash", input: {} }] },
  ]);
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(f.api, INPUT), new RegExp(USED_TOOL));
  const answers = f.denied as { requestId: string; response: { behavior: string; interrupt: boolean } }[];
  assert.deepEqual(answers.map((a) => [a.requestId, a.response.behavior, a.response.interrupt]), [["p1", "deny", false], ["p2", "deny", true]]);
  assert.equal(f.archived(), 1);
});

test("A turn that still runs after a timeout is interrupted before the agent is archived", async () => {
  const running = fakes([{ status: "timeout" }], [], "running");
  await assert.rejects(createFollowUpRewrite(deps()).rewrite(running.api, INPUT), /did not answer/);
  assert.equal(running.reloaded(), 1);
  assert.equal(running.archived(), 1);
  const idle = fakes([{ status: "idle", lastMessage: ANSWER }]);
  await createFollowUpRewrite(deps()).rewrite(idle.api, INPUT);
  assert.equal(idle.reloaded(), 0);
});
