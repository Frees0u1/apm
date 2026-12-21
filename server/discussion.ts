// Temporary discussion session for a decision card.
// Creates or reopens a standalone Paseo agent session seeded with the decision's question, choices,
// trade-offs, and linked issue/PR context. Never writes to engine state, never wakes the original
// worker, and never sets apm.run / apm.role / apm.request metadata so engine hooks ignore it.
import type { PaseoApi } from "@getpaseo/client";
import type { Decision, Settings } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import type { CachedSnapshot } from "./agents.ts";
import { lightChoice, models, providers, type LightSpec } from "./drafting-agent.ts";

type Api = Pick<PaseoApi, "agents" | "providers">;

export const DISCUSSION_META_KEY = "apm.discussion";

export function discussionIdempotencyKey(repo: string, decisionId: string): string {
  return `apm:discussion:${repo.toLowerCase()}:${decisionId}`;
}

export type DiscussionContext = {
  repo: string;
  decision: Decision;
  issueTitle?: string | null;
  prTitle?: string | null;
};

export function buildDiscussionPrompt({ repo, decision, issueTitle, prTitle }: DiscussionContext): string {
  const lines: string[] = [
    `You are helping the maintainer think through an open APM decision for ${repo}.`,
    "This is a temporary discussion session. Do not edit files, run write commands, or answer the decision yourself.",
    "Help the maintainer compare the options and trade-offs so they can answer on the board.",
    "",
    `Decision: ${decision.id} (${decision.kind})`,
  ];

  const issueNum = decision.ref?.issue ?? null;
  const prNum = decision.ref?.pr ?? null;
  if (issueNum !== null) {
    lines.push(`Issue: #${issueNum}${issueTitle ? ` — ${issueTitle}` : ""}`);
  }
  if (prNum !== null) {
    lines.push(`PR: #${prNum}${prTitle ? ` — ${prTitle}` : ""}`);
  }
  if (issueNum === null && prNum === null && decision.title) {
    lines.push(`Title: ${decision.title}`);
  }

  const question = decision.refused
    ? decision.question.replace(/\nLast answer refused: [\s\S]*$/, "")
    : decision.question;
  lines.push("", "Question:", question);
  if (decision.refused) {
    lines.push("", `Last answer refused: ${decision.refused}`);
  }

  if (decision.options.length) {
    lines.push("", "Options:");
    for (const opt of decision.options) {
      const recMark = decision.recommendation?.option === opt.id ? " [Recommended]" : "";
      lines.push(`- ${opt.id}: ${opt.label}${recMark}`);
      if (opt.effect) lines.push(`  Effect: ${opt.effect}`);
      if (opt.pros?.length) {
        for (const pro of opt.pros) lines.push(`  Pro: ${pro}`);
      }
      if (opt.cons?.length) {
        for (const con of opt.cons) lines.push(`  Con: ${con}`);
      }
    }
  }

  if (decision.recommendation) {
    const by = decision.recommendation.by ? ` (${decision.recommendation.by})` : "";
    lines.push(
      "",
      `Recommendation${by}: ${decision.recommendation.option}${decision.recommendation.why ? ` — ${decision.recommendation.why}` : ""}`,
    );
  }

  return lines.join("\n");
}

export type DiscussionDeps = {
  checkRepo(repo: string): Promise<unknown>;
  checkoutOf(repo: string): Promise<string | null>;
  read(repo: string): Promise<{ checkout: string | null; panel: { decisions: Decision[] } | null; error: string | null }>;
  settings(): Promise<Settings>;
  lightModels?(): Promise<Map<string, LightSpec>>;
  snapshot(repo: string): CachedSnapshot | null;
  titles(repo: string, numbers: number[]): Promise<Record<number, string>>;
};

export function createDiscussion(deps: DiscussionDeps) {
  async function resolveTitles(repo: string, decision: Decision): Promise<{ issueTitle: string | null; prTitle: string | null }> {
    const issueNum = decision.ref?.issue ?? null;
    const prNum = decision.ref?.pr ?? null;
    const snap = deps.snapshot(repo);
    let issueTitle = issueNum !== null ? (snap?.issues.find((x) => x.number === issueNum)?.title ?? null) : null;
    let prTitle = prNum !== null ? (snap?.prs.find((x) => x.number === prNum)?.title ?? null) : null;

    const missing: number[] = [];
    if (issueNum !== null && !issueTitle) missing.push(issueNum);
    if (prNum !== null && !prTitle && prNum !== issueNum) missing.push(prNum);
    if (missing.length) {
      try {
        const fetched = await deps.titles(repo, missing);
        if (issueNum !== null && !issueTitle && fetched[issueNum]) issueTitle = fetched[issueNum];
        if (prNum !== null && !prTitle && fetched[prNum]) prTitle = fetched[prNum];
      } catch (e) {
        ignore("falls back to decision.title when GitHub title lookup fails", e);
      }
    }

    if (decision.title) {
      if (issueNum !== null && prNum === null && !issueTitle) issueTitle = decision.title;
      else if (prNum !== null && issueNum === null && !prTitle) prTitle = decision.title;
    }
    return { issueTitle, prTitle };
  }

  return {
    async start(api: Api, repo: string, id: string): Promise<{ ok: true; agentId: string }> {
      await deps.checkRepo(repo);
      const checkout = await deps.checkoutOf(repo);
      if (!checkout) throw new Error(`No checkout of ${repo} on this host.`);
      const state = await deps.read(repo);
      if (state.error) throw new Error(state.error);
      const decision = state.panel?.decisions.find((d) => d.id === id);
      if (!decision) throw new Error(`Decision ${id} is no longer open.`);

      const { issueTitle, prTitle } = await resolveTitles(repo, decision);
      const prompt = buildDiscussionPrompt({ repo, decision, issueTitle, prTitle });

      const settings = await deps.settings();
      const pinned = settings.requests.provider || undefined;
      const { options, current, ranked } = await providers(api, pinned);
      if (!current) throw new Error("No agent on this host can start a discussion in safe or planning mode.");
      const tries = pinned && current === pinned ? [current] : ranked;
      const lights = (await deps.lightModels?.()) ?? new Map<string, LightSpec>();

      let lastError: unknown = null;
      for (const target of tries) {
        const mode = options.find((o) => o.id === target)?.mode;
        const listed = await models(api, target);
        const light = lightChoice(listed, lights.get(target));
        const model = (settings.requests.provider === target && settings.requests.model) || light.model?.id;
        if (!mode || !model) {
          lastError = new Error(`${target} lists no models on this host`);
          continue;
        }
        const thinking = model === light.model?.id ? light.thinking : null;
        try {
          const titleSuffix = decision.title ? `: ${decision.title.slice(0, 60)}` : "";
          const handle = await api.agents.create({
            idempotencyKey: discussionIdempotencyKey(repo, decision.id),
            config: { provider: `${target}/${model}`, modeId: mode, ...(thinking ? { thinkingOptionId: thinking } : {}) },
            cwd: checkout,
            prompt,
            title: `Discussion ${decision.id}${titleSuffix}`,
            labels: { [DISCUSSION_META_KEY]: repo },
            metadata: { [DISCUSSION_META_KEY]: { repo, decisionId: decision.id } },
          });
          return { ok: true as const, agentId: handle.id };
        } catch (e) {
          lastError = e;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("No agent on this host could start the discussion.");
    },
  };
}
