// The AI rewrite of the Edit follow-up sheet: a light agent (the one of New request drafting) reads the maintainer's short
// instruction with the current question and hints, and returns a proposed question and hints. It returns text only and never
// saves: only the sheet's Save writes, through `apm.follow-up.edit`. Every dependency is injected, so tests use a fake agent.
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import type { Settings } from "../shared/contracts.ts";
import { followUpReportSchema } from "../shared/follow-up-report.ts";
import { firstLine } from "../shared/helpers.mjs";
import { ignore } from "../shared/ignore.mjs";
import { createLightAgent, type LightSpec } from "./drafting-agent.ts";

type Api = Pick<PaseoApi, "agents" | "providers">;
type Report = z.infer<typeof followUpReportSchema>;
type MissingItem = { key: string; grantable: boolean; reason?: string | null; sandboxNote?: string };

export type RewriteInput = { repo: string; id: string; instruction: string; question: string; hints: string[]; fromMissing: boolean };
export type RewriteDeps = {
  checkRepo(repo: string): Promise<unknown>;
  checkoutOf(repo: string): Promise<string | null>;
  settings(): Promise<Settings>;
  lightModels?(): Promise<Map<string, LightSpec>>;
  // The stored reports of the follow-up, newest first or not (the order is fixed here).
  reports(repo: string, id: string): Promise<{ reports: Report[] }>;
  // The items of the `follow-up-missing` card (`follow-up missing <id> --json`).
  missing(repo: string, id: string): Promise<{ items: MissingItem[] }>;
  timeoutMs?: number;
  log?(message: string): void;
};

const REWRITE_TIMEOUT_MS = 120_000;
export const USED_TOOL = "The agent used a tool; nothing was changed";

// The agent answers with this JSON object: the whole proposal, not a patch.
const rewriteAnswer = z.object({ question: z.string(), hints: z.array(z.string()) });
const rewriteJsonSchema: Record<string, unknown> = {
  type: "object",
  properties: { question: { type: "string" }, hints: { type: "array", items: { type: "string" } } },
  required: ["question", "hints"],
  additionalProperties: false,
};

type RewriteContext = {
  instruction: string; question: string; hints: string[];
  summary: string | null; missing: { what: string; reason: string; provider: string; source: string }[];
  items: MissingItem[] | null;
};

const quote = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");

export function buildRewritePrompt(c: RewriteContext): string {
  const lines = [
    "You help a maintainer edit one follow-up of an APM repository. A follow-up is a standing question that an agent answers in each report run.",
    "Rewrite the `question` and the `hints` of the follow-up as the maintainer's instruction says. Change only what the instruction needs.",
    "Keep the language of the current question and hints. The maintainer's instruction can be in any language.",
    "Do not use any tool, do not edit files and do not run commands. Answer from this prompt only.",
    'Answer only with one JSON object: {"question": string, "hints": string[]}. It holds the whole new text, not a patch. "hints" is a list of short hints, one string each; it can be empty.',
    "A value never starts with a dash and a letter, for example `--json` or `-x`.",
    "",
    "Maintainer's instruction:",
    quote(c.instruction),
    "",
    "Current question:",
    quote(c.question),
    "",
    c.hints.length ? "Current hints:" : "Current hints: none",
    ...c.hints.map((h) => `- ${h.replace(/\n/g, " ")}`),
  ];
  if (c.summary) lines.push("", "Summary of the last report:", quote(c.summary));
  if (c.missing.length) {
    lines.push("", "The last report could not read:");
    for (const m of c.missing) lines.push(`- ${m.what} (${m.source}, ${m.provider}): ${m.reason}`);
  }
  if (c.items) {
    lines.push("", "The maintainer opened this sheet from a card: the last run could not use these items.");
    for (const i of c.items) {
      lines.push(`- ${i.key}`, `  grantable: ${i.grantable ? "yes" : "no"}`);
      if (i.reason) lines.push(`  reason: ${i.reason}`);
      if (i.sandboxNote) lines.push(`  sandboxNote: ${i.sandboxNote}`);
    }
    lines.push("An item with grantable: no cannot be allowed by any permission entry. The follow-up can stop asking for it: remove the sentence that needs it from the question or the hints, and name another source if the instruction gives one.");
  }
  return lines.join("\n");
}

const isPlanExit = (name: string) => /exit_?plan_?mode/i.test(name);

// The JSON object in a text: the whole text, a fenced block, or the outermost braces.
export function parseRewrite(text: string): z.infer<typeof rewriteAnswer> | null {
  const candidates = [text, /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const raw of candidates) {
    if (!raw?.trim()) continue;
    try {
      const parsed = rewriteAnswer.safeParse(JSON.parse(raw.trim()));
      if (parsed.success) return parsed.data;
    } catch (e) {
      ignore("a candidate that is not JSON: try the next", e);
    }
  }
  return null;
}

export function createFollowUpRewrite(deps: RewriteDeps) {
  const timeoutMs = deps.timeoutMs ?? REWRITE_TIMEOUT_MS;
  const log = deps.log ?? (() => {});

  // The context read on the server: the latest report, and the card items when the sheet came from the card. A failed read
  // leaves that part out: the rewrite still works from the instruction and the current text.
  async function context(input: RewriteInput): Promise<RewriteContext> {
    const [reports, items] = await Promise.all([
      deps.reports(input.repo, input.id).catch((e) => { ignore("the rewrite works without the last report", e); return { reports: [] as Report[] }; }),
      input.fromMissing
        ? deps.missing(input.repo, input.id).then((r) => r.items, (e) => { ignore("the rewrite works without the card items", e); return null; })
        : Promise.resolve(null),
    ]);
    const latest = [...reports.reports].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    return {
      instruction: input.instruction.trim(), question: input.question, hints: input.hints,
      summary: latest?.summary?.trim() || null, missing: latest?.missing ?? [], items,
    };
  }

  type Wait = Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>;
  const pendingOf = (h: PaseoAgentHandle, res: Wait) => res.final?.pendingPermissions ?? h.pendingPermissions ?? [];
  // Refuses each pending request. A plan exit is refused without interrupting: the agent stays in plan mode and answers. Any
  // other request is a tool: the answer interrupts the turn. A refused answer that fails is logged; the call still fails.
  async function deny(h: PaseoAgentHandle, perms: ReturnType<typeof pendingOf>, exitOnly: boolean) {
    for (const p of perms) {
      await h.respondToPermission({
        requestId: p.id,
        response: { behavior: "deny", message: exitOnly ? "Stay in plan mode: answer with the JSON in your message." : "No tools: answer from the prompt alone.", interrupt: !exitOnly },
      }).catch((e: Error) => log(`deny: ${e.message}`));
    }
  }

  // One turn of the agent, checked: no tool, an answer before the deadline, a JSON object of the two fields.
  async function turn(h: PaseoAgentHandle) {
    const deadline = Date.now() + timeoutMs;
    let plan = "";
    let res = await h.waitForFinish(timeoutMs);
    if (res.status === "permission") {
      const perms = pendingOf(h, res);
      const exitOnly = perms.length > 0 && perms.every((p) => isPlanExit(p.name) || p.kind === "plan");
      for (const p of perms) if (exitOnly && typeof p.input?.plan === "string") plan = p.input.plan;
      await deny(h, perms, exitOnly);
      if (!exitOnly) throw new Error(USED_TOOL);
      res = await h.waitForFinish(Math.max(1, deadline - Date.now()));
      if (res.status === "permission") {
        // A second request after the plan exit is a tool: refuse it and stop the turn, so nothing waits on the daemon.
        await deny(h, pendingOf(h, res), false);
        throw new Error(USED_TOOL);
      }
    }
    if (res.status === "timeout") throw new Error(`The agent did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
    if (res.status === "error") throw new Error(`The agent stopped${res.error ? `: ${res.error}` : ""}`);
    return answerOf(h, res.lastMessage ?? "", plan);
  }

  // The finished turn: no tool call in it, and a JSON object of the two fields in its text, its last message or its plan.
  async function answerOf(h: PaseoAgentHandle, lastMessage: string, plan: string) {
    const page = await h.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const all = page.entries ?? [];
    const id = [...all].reverse().find((e) => e.turnId)?.turnId ?? null;
    const entries = id ? all.filter((e) => e.turnId === id) : all;
    if (entries.some((e) => e.item.type === "tool_call" && !isPlanExit(String((e.item as { name?: unknown }).name ?? "")))) throw new Error(USED_TOOL);
    const text = entries.filter((e) => e.item.type === "assistant_message").map((e) => (e.item as { text: string }).text).join("\n\n");
    const answer = [text, lastMessage, plan].map((t) => (t ? parseRewrite(t) : null)).find(Boolean) ?? null;
    if (!answer) throw new Error("The agent's answer was not a question and hints");
    return answer;
  }

  return {
    async rewrite(api: Api, input: RewriteInput): Promise<{ question: string; hints: string[] }> {
      await deps.checkRepo(input.repo);
      const checkout = await deps.checkoutOf(input.repo);
      if (!checkout) throw new Error(`No checkout of ${input.repo} on this host.`);
      const prompt = buildRewritePrompt(await context(input));
      const settings = await deps.settings();
      const handle = await createLightAgent({
        api,
        pinnedProvider: settings.requests.provider || undefined,
        pinnedModel: { provider: settings.requests.provider, model: settings.requests.model },
        lightModels: deps.lightModels,
        noProviderError: "No agent on this host can rewrite without tools. Choose one under Settings, Default drafting agent.",
        startFailedError: "No agent on this host could start the rewrite",
        create: { cwd: checkout, prompt, background: true, outputSchema: rewriteJsonSchema, title: `Rewrite ${input.id}` },
      });
      try {
        const answer = await turn(handle);
        // A hint is one line: a line break in it would split into two hints when the sheet takes them, so it splits here, where
        // the checks of the sheet see each line.
        return { question: answer.question, hints: answer.hints.flatMap((h) => h.split(/\r?\n/)).map((h) => h.trim()).filter(Boolean) };
      } catch (e) {
        throw new Error(firstLine(e));
      } finally {
        // The agent never outlives the call: a turn that still runs (a timeout) is interrupted first, and a failed interrupt or
        // archive is logged, not raised.
        try { if (handle.status !== "idle") await handle.reload(); } catch (e) { log(`interrupt: ${(e as Error).message}`); }
        await handle.archive().catch((e: Error) => log(`archive: ${e.message}`));
      }
    },
  };
}
