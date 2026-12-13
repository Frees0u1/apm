// The progress line on a PR card (docs/architecture-v3 section 14): where the PR stands in the v3 pipeline, from the
// engine's records on this host (the issue's implementer binding, the PR's reviewer record) and the PR itself.
//
//   Plan ✓ · Reviewer 1/2 · Handover `#2` (self-review ✓) · CI ✓ · Verifier ✓ · Ready to approve
//
// Reviewer x/y is returned/planned: the planner decides y, x counts the reviewers that reported. "Reviewer —" means the
// plan asked for none. A skip by the maintainer's approval and a reviewer that never reported are said on hover.
import { z } from "zod";

export const reviewerSlotSchema = z.object({ focus: z.string().nullable(), provider: z.string().nullable(), status: z.string(), wait: z.string().nullable().default(null) });
export const progressSchema = z.object({
  plan: z.boolean().nullable(),
  reviewers: z.object({
    planned: z.number(), returned: z.number(), skipped: z.number(), missing: z.number(), waiting: z.number(),
    slots: z.array(reviewerSlotSchema).default([]),
  }).nullable(),
  handovers: z.number(),
  // The range the latest self-review covered: from the previous handover head (null on the first) to the latest.
  selfReview: z.object({ from: z.string().nullable(), to: z.string() }).nullable(),
  // What the issue's implementer is doing: a turn kind while one runs, "standby", "waiting on <signal> <target>", "stalled: <reason>", or null.
  implementer: z.string().nullable(),
  // The PR's verifier runs that wait on a subscription: `Verifier waiting on main-green`.
  waiting: z.array(z.string()).default([]),
});
export type Progress = z.infer<typeof progressSchema>;

// A subscription { signal, target }, or the old { on, issue?, pr? } record (engine/subscription.mjs).
export type Wait = { signal?: string; target?: number | null; on?: string; issue?: number; pr?: number };

export type Raw = {
  binding?: { wait?: Wait | null; lastHandoverHead?: string | null; handovers?: number; turn?: { kind?: string } | null; inbox?: { kind?: string }[]; history?: { what: string; head?: string | null }[] } | null;
  stall?: { reason: string } | null;
  review?: { planned?: number; sent?: boolean | null; slots?: { focus?: string | null; provider?: string | null; providers?: string[]; status: string; wait?: Wait | null }[] } | null;
  planned?: boolean | null;
  // The PR's runs that carry a wait (runs/<id>.json `wait`): the verifier's.
  runWaits?: { role: string; wait: Wait }[];
};

const DONE = ["returned", "skipped"];

// What a recorded wait (engine/waits.mjs) says: `waiting on pr-merged #623` or `waiting on main-green`.
export const waitText = (w: Wait): string => {
  const signal = w.signal ?? w.on ?? "?";
  const target = signal === "main-green" ? null : (w.target ?? w.issue ?? w.pr ?? null);
  return `waiting on ${signal}${target ? ` #${target}` : ""}`;
};

// The engine's raw records for one PR into its progress. Null when the engine has none (a PR outside the workflow).
export function progressOf({ binding = null, stall = null, review = null, planned = null, runWaits = [] }: Raw): Progress | null {
  if (!binding && !review && planned === null && !runWaits.length) return null;
  const slots = review?.slots ?? [];
  const count = (s: string) => slots.filter((x) => x.status === s).length;
  const heads = (binding?.history ?? []).filter((h) => (h.what === "handover" || h.what === "handover.settled") && h.head).map((h) => h.head as string);
  const to = binding?.lastHandoverHead ?? heads.at(-1) ?? null;
  const from = [...heads].reverse().find((h) => h !== to) ?? null;
  return {
    plan: planned,
    reviewers: review ? {
      planned: review.planned ?? slots.length, returned: count("returned"), skipped: count("skipped"), missing: count("missing"),
      waiting: slots.filter((x) => !DONE.includes(x.status) && x.status !== "missing").length,
      slots: slots.map((x) => ({ focus: x.focus ?? null, provider: x.provider ?? x.providers?.at(-1) ?? null, status: x.status, wait: x.wait ? waitText(x.wait) : null })),
    } : null,
    handovers: binding?.handovers ?? 0,
    selfReview: to ? { from, to } : null,
    waiting: runWaits.map((r) => `${r.role[0].toUpperCase()}${r.role.slice(1)} ${waitText(r.wait)}`),
    implementer: stall ? `stalled: ${stall.reason}` : binding?.wait ? waitText(binding.wait) : binding?.turn ? `running ${binding.turn.kind ?? "turn"}` : binding ? "standby" : null,
  };
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "start");

// The line's parts, in pipeline order. checks and verdict are the card's own fields.
export function progressParts(p: Progress, { checks, verdict }: { checks: "pass" | "fail" | "pending" | "none"; verdict: "pass" | "fail" | "none" | null }): string[] {
  const parts: string[] = [];
  if (p.plan !== null) parts.push(`Plan ${p.plan ? "✓" : "…"}`);
  const r = p.reviewers;
  parts.push(!r || !r.planned ? "Reviewer —" : `Reviewer ${r.returned}/${r.planned}${r.skipped ? ` (${r.skipped} skipped)` : ""}`);
  if (p.handovers) parts.push(`Handover #${p.handovers}${p.selfReview ? " (self-review ✓)" : ""}`);
  if (checks !== "none") parts.push(`CI ${checks === "pass" ? "✓" : checks === "fail" ? "✗" : "…"}`);
  if (verdict === "pass" || verdict === "fail") parts.push(`Verifier ${verdict === "pass" ? "✓" : "✗"}`);
  parts.push(...p.waiting);
  if (verdict === "pass" && checks !== "fail" && (!r || !r.planned || r.returned + r.skipped >= r.planned)) parts.push("Ready to approve");
  return parts;
}

// The hover text: each reviewer slot, the waiting hint, the self-review range and the implementer's state.
export function progressDetail(p: Progress): string {
  const lines: string[] = [];
  const r = p.reviewers;
  if (r?.planned) {
    for (const s of r.slots) lines.push(`Reviewer ${s.focus ?? "whole change"}${s.provider ? ` (${s.provider})` : ""}: ${s.status === "missing" ? "never reported" : s.status === "skipped" ? "skipped by your approval" : s.wait ?? s.status}`);
    if (r.waiting) lines.push("The verifier waits for the reviewers; approve the current head to skip them.");
  }
  lines.push(...p.waiting);
  if (p.selfReview) lines.push(`Self-review covered ${short(p.selfReview.from)}..${short(p.selfReview.to)}`);
  if (p.implementer) lines.push(`Implementer: ${p.implementer}`);
  return lines.join("\n");
}
