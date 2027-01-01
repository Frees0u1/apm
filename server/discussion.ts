// Temporary discussion session for a decision card.
// Creates or reopens a standalone Paseo agent session seeded with the decision's question, choices,
// trade-offs, and linked issue/PR context. Never writes to engine state, never wakes the original
// worker, and never sets apm.run / apm.role / apm.request metadata so engine hooks ignore it.
import fs from "node:fs/promises";
import type { PaseoApi } from "@getpaseo/client";
import type { CardDiscussKind, Decision, Settings } from "../shared/contracts.ts";
import { cardKindOf } from "../shared/card-kind.ts";
import type { ForYouItem } from "../shared/panel.ts";
import { ignore } from "../shared/ignore.mjs";
import type { CachedSnapshot } from "./agents.ts";
import { createLightAgent, type LightSpec } from "./drafting-agent.ts";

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

  lines.push(...decisionFactLines(decision));
  return lines.join("\n");
}

// The question, the options with their trade-offs and the recommendation: the same lines for a repository decision and a machine decision.
function decisionFactLines(decision: Decision): string[] {
  const lines: string[] = [];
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
  return lines;
}

type MachineDiscussionContext = { key: string; decision: Decision; repos: { repo: string; id: string }[] };

// A machine decision has no issue or PR and no checkout: the message holds the decision and the repositories that hold it.
export function buildMachineDiscussionPrompt({ decision, repos }: MachineDiscussionContext): string {
  return [
    "You are helping the maintainer think through an open APM decision of this machine.",
    "This is a temporary discussion session. Do not edit files, run write commands, or answer the decision yourself.",
    "Help the maintainer compare the options and trade-offs so they can answer on the board.",
    "This session has no repository checkout: it runs in an empty folder.",
    "",
    `Decision: ${decision.kind}${decision.title ? ` — ${decision.title}` : ""}`,
    "Held by:",
    ...repos.map((r) => `- ${r.repo} (${r.id})`),
    ...decisionFactLines(decision),
  ].join("\n");
}

// One card, one session: the key of a decision card is the key of `apm.decision.discuss`.
// The key of a PR card (`pr:<n>`) lasts as long as the PR, while the facts of the card change. `version` names the
// facts that the first message holds, so a new reason or head opens a new session and never reopens a stale one.
export function cardDiscussionIdempotencyKey(repo: string, kind: CardDiscussKind, key: string, version = ""): string {
  if (kind === "decision" && key.startsWith("d:")) return discussionIdempotencyKey(repo, key.slice(2));
  return `apm:discussion:${repo.toLowerCase()}:${kind}:${key}${version ? `:${version}` : ""}`;
}

function cardVersionOf(item: ForYouItem): string {
  if (item.kind === "pr") return item.code || item.reason;
  if (item.kind === "mergeHold") return [item.entry.stage, item.entry.head, item.entry.approvedHead, item.reason].map((v) => v ?? "").join(":");
  return "";
}

type CardLink = { label: "Issue" | "PR" | "Subject"; number: number; title: string | null };
type MissingItemFact = { key: string; shape: string; pattern: string | null; grantable: boolean; count7d: number; reason?: string | null; why?: string };
type CardContext = { repo: string; item: ForYouItem; links: CardLink[]; explain?: string | null; missing?: MissingItemFact[] | null };

const cardPreamble = (repo: string, what: string) => [
  `You are helping the maintainer think through an open APM ${what} for ${repo}.`,
  "This is a temporary discussion session. Do not edit files, run write commands, or answer the card yourself.",
  "Help the maintainer understand the facts and the choices so they can answer on the board.",
  "",
];
const linkLines = (links: CardLink[]) => links.map((l) => `${l.label}: #${l.number}${l.title ? ` — ${l.title}` : ""}`);
const quoted = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");

function permissionPrompt({ repo, item, links, explain }: CardContext): string {
  const ask = (item as Extract<ForYouItem, { kind: "permission" }>).ask;
  return [
    ...cardPreamble(repo, "permission request"),
    `Role: ${ask.role}`,
    `Command: ${ask.subject ?? ask.pattern ?? "(none)"}`,
    ...(ask.pattern && ask.pattern !== ask.subject ? [`Pattern: ${ask.pattern}`] : []),
    `Rule: ${ask.rule ?? "(none)"}`,
    ...(ask.held ? [`Held reason: ${ask.held}`] : []),
    ...linkLines(links),
    "",
    "Permission explain output (`apm-flow permissions explain`):",
    explain ? explain : "The explain output is not available.",
  ].join("\n");
}

function questionPrompt({ repo, item, links }: CardContext): string {
  const ask = (item as Extract<ForYouItem, { kind: "permission" }>).ask;
  const lines = [...cardPreamble(repo, "question from a worker"), ...linkLines(links), `Asked by: ${ask.role}`];
  for (const q of ask.question?.questions ?? []) {
    lines.push("", `Question: ${q.question}`);
    for (const o of q.options) lines.push(`- ${o.label}${o.description ? `: ${o.description}` : ""}`);
    if (q.multiSelect) lines.push("(The maintainer can pick more than one choice.)");
  }
  return lines.join("\n");
}

function intakePrompt({ repo, item, links }: CardContext): string {
  const ask = (item as Extract<ForYouItem, { kind: "permission" }>).ask;
  const draft = ask.draft;
  return [
    ...cardPreamble(repo, "held filing of a new issue"),
    `Held reason: ${ask.held ?? "(none)"}`,
    `Filed by: ${ask.role}`,
    ...linkLines(links),
    `Title: ${draft?.title ?? "(none)"}`,
    `Type: ${draft?.type ?? "(none)"}`,
    ...(draft?.error ? [`Draft error: ${draft.error}`] : []),
    "",
    "Draft body:",
    draft?.body ? quoted(draft.body) : "(none)",
  ].join("\n");
}

function followUpMissingPrompt({ repo, item, links, missing }: CardContext): string {
  const d = (item as Extract<ForYouItem, { kind: "decision" }>).decision;
  const lines = [...cardPreamble(repo, "follow-up card about missing access"), `Follow-up: ${d.context?.followUp ?? d.id}`, ...linkLines(links), "", "Question:", d.question];
  if (missing?.length) {
    lines.push("", "Missing items:");
    for (const m of missing) {
      lines.push(`- ${m.key} (${m.grantable ? "can be allowed" : "cannot be allowed"}; ${m.count7d} in 7 days)${m.reason ?? m.why ? `: ${m.reason ?? m.why}` : ""}`);
    }
  } else lines.push("", "The list of missing items is not available.");
  return lines.join("\n");
}

function mergeHoldPrompt({ repo, item, links }: CardContext): string {
  const it = item as Extract<ForYouItem, { kind: "mergeHold" }>;
  const e = it.entry;
  return [
    ...cardPreamble(repo, "merge hold"),
    ...linkLines(links),
    `Hold reason: ${it.reason}`,
    `Stage: ${e.stage}`,
    `Approved head: ${e.approvedHead ?? "none"}`,
    `Current head: ${e.head ?? "unknown"}`,
    ...(e.clears ? [`Clears when: ${e.clears}`] : []),
  ].join("\n");
}

function prPrompt({ repo, item, links }: CardContext): string {
  const it = item as Extract<ForYouItem, { kind: "pr" }>;
  return [
    ...cardPreamble(repo, "pull request that waits on the maintainer"),
    ...linkLines(links),
    `Reason code: ${it.code || "(none)"}`,
    `Reason: ${it.reason}`,
    ...(it.draft ? ["The PR is a draft."] : []),
  ].join("\n");
}

function followUpReportPrompt({ repo, item, links }: CardContext): string {
  const it = item as Extract<ForYouItem, { kind: "followUp" }>;
  const r = it.report;
  return [
    ...cardPreamble(repo, "follow-up report"),
    `Follow-up: ${it.followUp.id} — ${it.followUp.title}`,
    ...linkLines(links),
    `Report status: ${r.status}`,
    `Report time: ${r.at}`,
    "",
    "Report text:",
    r.details ?? r.summary ?? "",
    ...(r.action ? ["", `Action: ${r.action}`] : []),
  ].join("\n");
}

function buildCardPrompt(kind: CardDiscussKind, ctx: CardContext, titles?: { issueTitle?: string | null; prTitle?: string | null }): string {
  switch (kind) {
    case "permission": return permissionPrompt(ctx);
    case "question": return questionPrompt(ctx);
    case "intake": return intakePrompt(ctx);
    case "followUpMissing": return followUpMissingPrompt(ctx);
    case "mergeHold": return mergeHoldPrompt(ctx);
    case "pr": return prPrompt(ctx);
    case "followUpReport": return followUpReportPrompt(ctx);
    case "decision":
      return buildDiscussionPrompt({ repo: ctx.repo, decision: (ctx.item as Extract<ForYouItem, { kind: "decision" }>).decision as unknown as Decision, ...titles });
  }
}

// `permissions explain <role> '<command>'` judges a shell command. The subject of any other request is a tool label
// (`Edit <path>`, `Read <path>`, `Skill <name>`, `mcp <server>/<tool>`, a fetch, a sub-agent or `needs:tool`), as in
// `requestFromSubject` (workflow/lib/broker-request.mjs): explaining it would give the rule of a shell command that
// does not exist. The grant pattern is no command either, so there is no fallback to it.
const TOOL_LABEL = /^(?:Edit|Write|MultiEdit|NotebookEdit|Read|Glob|Grep|Skill|mcp|WebFetch|WebSearch|Fetch|Task|Agent|other|question|sub_agent)(?: |$)|^\S+:(?: |$)/;
function shellCommandOf(ask: Extract<ForYouItem, { kind: "permission" }>["ask"]): string | null {
  const { subject, rule } = ask;
  if (!subject || rule === "question" || rule === "report-question" || rule?.startsWith("needs:tool") || TOOL_LABEL.test(subject)) return null;
  return subject;
}

// The issue and PR numbers that a card links, with the title the card itself shows (or null).
function linkedOf(item: ForYouItem): CardLink[] {
  const out: CardLink[] = [];
  const add = (label: CardLink["label"], number: number | null | undefined, title: string | null = null) => {
    if (number != null && !out.some((l) => l.number === number)) out.push({ label, number, title });
  };
  if (item.kind === "permission") { add("Issue", item.ask.ref?.issue); add("PR", item.ask.ref?.pr); }
  else if (item.kind === "decision") { add("Issue", item.decision.ref?.issue, item.decision.ref?.pr == null ? (item.decision.title ?? null) : null); add("PR", item.decision.ref?.pr, item.decision.ref?.issue == null ? (item.decision.title ?? null) : null); }
  else if (item.kind === "pr") { add("PR", item.pr, item.title); for (const n of item.issues) add("Issue", n); }
  else if (item.kind === "mergeHold") { add("PR", item.pr, item.title); add("Issue", item.entry.issue ?? item.entry.linkedIssue); }
  else add("Subject", item.followUp.subject);
  return out;
}

// One machine decision, one session: the key has its own `machine:` segment, and a repository key holds `owner/name`.
// The machine key names the kind of decision (`host-fault:<cause>`, `quota:<provider>@<reset>`), not one occurrence. The
// version is the sorted `repo:id` pairs that hold it, so a new occurrence of the same fault opens a new session.
export function machineDiscussionIdempotencyKey(key: string, repos: { repo: string; id: string }[] = []): string {
  const version = repos.map((r) => `${r.repo.toLowerCase()}:${r.id}`).sort().join(",");
  return `apm:discussion:machine:${key}${version ? `:${version}` : ""}`;
}

export type DiscussionDeps = {
  // The machine decision of a key and the repositories that hold it, or null (server/machine.ts decisionOf).
  machineDecision?(key: string): Promise<{ decision: Decision; repos: { repo: string; id: string }[] } | null>;
  // The empty working folder of the machine sessions (server/apm-paths.mjs discussionHomeDir).
  machineHome?(): string;
  checkRepo(repo: string): Promise<unknown>;
  // The Needs you items of the repository now (the For you model).
  forYou?(repo: string): Promise<{ items: ForYouItem[]; error: string | null }>;
  // `apm-flow permissions explain <role> <command> --json`, as text. Rejects when the command fails.
  explain?(repo: string, role: string, command: string): Promise<string>;
  // The items of a follow-up-missing card.
  missing?(repo: string, followUp: string): Promise<MissingItemFact[]>;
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

  // The titles of the linked numbers: the card's own title, then the snapshot, then one GitHub read.
  async function linkTitles(repo: string, links: CardLink[]): Promise<CardLink[]> {
    const snap = deps.snapshot(repo);
    const known = (l: CardLink) => l.title ?? snap?.issues.find((x) => x.number === l.number)?.title ?? snap?.prs.find((x) => x.number === l.number)?.title ?? null;
    let out = links.map((l) => ({ ...l, title: known(l) }));
    const missing = out.filter((l) => !l.title).map((l) => l.number);
    if (missing.length) {
      try {
        const fetched = await deps.titles(repo, missing);
        out = out.map((l) => ({ ...l, title: l.title ?? fetched[l.number] ?? null }));
      } catch (e) {
        ignore("a link without a title shows its number only", e);
      }
    }
    return out;
  }

  // The reads that only some kinds need. A failed read leaves the field out, and the prompt says so.
  async function cardFacts(repo: string, kind: CardDiscussKind, ctx: CardContext): Promise<CardContext> {
    const { item } = ctx;
    if (kind === "permission" && item.kind === "permission") {
      const command = shellCommandOf(item.ask);
      // A command that starts with a dash would read as an option of the CLI: the prompt then has no explain output.
      if (command && !command.startsWith("-") && deps.explain) {
        try { ctx.explain = await deps.explain(repo, item.ask.role, command); } catch (e) { ignore("the prompt says the explain output is not available", e); }
      }
    }
    if (kind === "followUpMissing" && item.kind === "decision" && item.decision.context?.followUp && deps.missing) {
      try { ctx.missing = await deps.missing(repo, item.decision.context.followUp); } catch (e) { ignore("the prompt says the missing items are not available", e); }
    }
    return ctx;
  }

  async function open(api: Api, { repo, checkout, prompt, idempotencyKey, title, metadata }: { repo: string; checkout: string; prompt: string; idempotencyKey: string; title: string; metadata: Record<string, string> }) {
    const settings = await deps.settings();
    const handle = await createLightAgent({
      api,
      pinnedProvider: settings.requests.provider || undefined,
      pinnedModel: { provider: settings.requests.provider, model: settings.requests.model },
      lightModels: deps.lightModels,
      noProviderError: "No agent on this host can start a discussion in safe or planning mode.",
      startFailedError: "No agent on this host could start the discussion.",
      create: { idempotencyKey, cwd: checkout, prompt, title, labels: { [DISCUSSION_META_KEY]: repo }, metadata: { [DISCUSSION_META_KEY]: metadata } },
    });
    return { ok: true as const, agentId: handle.id };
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
      const titleSuffix = decision.title ? `: ${decision.title.slice(0, 60)}` : "";
      return open(api, { repo, checkout, prompt, idempotencyKey: discussionIdempotencyKey(repo, decision.id), title: `Discussion ${decision.id}${titleSuffix}`, metadata: { repo, decisionId: decision.id } });
    },

    // A machine decision card: no repository, no checkout. The session runs in an empty state folder.
    async startMachine(api: Api, key: string): Promise<{ ok: true; agentId: string }> {
      if (!deps.machineDecision || !deps.machineHome) throw new Error("This host cannot read machine decisions.");
      const held = await deps.machineDecision(key);
      if (!held) throw new Error(`Decision ${key} is no longer open.`);
      const home = deps.machineHome();
      await fs.mkdir(home, { recursive: true });
      const prompt = buildMachineDiscussionPrompt({ key, ...held });
      const titleSuffix = held.decision.title ? `: ${held.decision.title.slice(0, 60)}` : "";
      return open(api, { repo: "machine", checkout: home, prompt, idempotencyKey: machineDiscussionIdempotencyKey(key, held.repos), title: `Discussion ${held.decision.kind}${titleSuffix}`, metadata: { machine: "true", key } });
    },

    // Any Needs you card: the card is looked up by its key in the live For you model and must have the requested kind.
    async startCard(api: Api, repo: string, kind: CardDiscussKind, key: string): Promise<{ ok: true; agentId: string }> {
      await deps.checkRepo(repo);
      const checkout = await deps.checkoutOf(repo);
      if (!checkout) throw new Error(`No checkout of ${repo} on this host.`);
      if (!deps.forYou) throw new Error("This host cannot read the For you model.");
      const state = await deps.forYou(repo);
      const item = state.items.find((it) => it.key === key && cardKindOf(it) === kind);
      if (!item) {
        if (state.error && !state.items.length) throw new Error(state.error);
        throw new Error(`Card ${key} is no longer open.`);
      }

      const links = await linkTitles(repo, linkedOf(item));
      const ctx = await cardFacts(repo, kind, { repo, item, links });
      const titles = { issueTitle: links.find((l) => l.label === "Issue")?.title ?? null, prTitle: links.find((l) => l.label === "PR")?.title ?? null };
      const prompt = buildCardPrompt(kind, ctx, titles);
      return open(api, { repo, checkout, prompt, idempotencyKey: cardDiscussionIdempotencyKey(repo, kind, key, cardVersionOf(item)), title: `Discussion ${key}`, metadata: { repo, kind, key } });
    },
  };
}
