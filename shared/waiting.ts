// Why nothing runs on an issue card right now, as one chip: a short label, an icon, a tone, and the full words in `detail`
// (tooltip / accessibility label). No Node imports: loaded by both client and tests.
//
// One state per card. Precedence, first match wins: paused or closing  >  a queued engine job  >  the reason Start now is refused.
// A PR shows its stage in For you › In flight instead (client/InFlight.tsx).
import type { QueuedJob } from "./panel.ts";
import { refusalText, type StartRefusal } from "./cards.ts";
import { english, type Tr } from "./i18n/tr.ts";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";

export type WaitingKind = "capacity" | "quota" | "held" | "paused" | "closing" | "queued" | "cant-start";
export type WaitingTone = "danger" | "warning" | "muted";
export type Waiting = { kind: WaitingKind; label: string; icon: string; tone: WaitingTone; detail: string };

const LOOK: Record<WaitingKind, { label: string; key: KitMessageKey; icon: string; tone: WaitingTone }> = {
  capacity: { label: "Waiting for capacity", key: "kit.waiting.capacity", icon: "Hourglass", tone: "warning" },
  quota: { label: "Waiting for quota", key: "kit.waiting.quota", icon: "Gauge", tone: "warning" },
  held: { label: "Held", key: "kit.waiting.held", icon: "Lock", tone: "muted" },
  paused: { label: "Paused", key: "kit.waiting.paused", icon: "Pause", tone: "muted" },
  closing: { label: "Closing", key: "kit.waiting.closing", icon: "X", tone: "muted" },
  queued: { label: "Queued", key: "kit.waiting.queued", icon: "Clock", tone: "muted" },
  "cant-start": { label: "Can't start", key: "kit.waiting.cantStart", icon: "Ban", tone: "muted" },
};

const make = (kind: WaitingKind, detail: string, tr: Tr): Waiting => {
  const { label, key, icon, tone } = LOOK[kind];
  return { kind, label: tr({ key }, label), icon, tone, detail };
};

// The kind of an engine admission reason (QueuedJob.reasons), from the words admit.mjs uses. That text comes from the
// engine in English: only these reasons are read by their words. A refusal of Start now carries typed kinds instead.
export function reasonKind(reason: string): WaitingKind {
  // What the reason starts with names it (a hold's own text may mention capacity or quota); then the words inside.
  if (/^(held|deferred)\b/i.test(reason)) return "held";
  if (/^paused\b/i.test(reason)) return "paused";
  if (/capacity/i.test(reason)) return "capacity";
  if (/quota|no \w+ provider available/i.test(reason)) return "quota";
  if (/\b(held|deferred)\b/i.test(reason)) return "held";
  if (/paused/i.test(reason)) return "paused";
  return "queued";
}

// Several reasons name the most blocking first: a hold or pause outlasts a full slot, which outlasts a tick.
const ORDER: WaitingKind[] = ["held", "paused", "quota", "capacity", "queued"];

function fromJobs(jobs: readonly QueuedJob[], tr: Tr): Waiting | null {
  if (!jobs.length) return null;
  const kinds = jobs.flatMap((j) => (j.reasons.length ? j.reasons.map(reasonKind) : ["queued" as const]));
  const kind = ORDER.find((k) => kinds.includes(k)) ?? "queued";
  const say = (key: KitMessageKey, fallback: string, vars?: Record<string, string>) => tr({ key, vars }, fallback);
  const detail = jobs.map((j) => {
    const what = j.phase ?? j.role;
    const head = what ? say("kit.waiting.queuedWhat", `Queued ${what}`, { what }) : say("kit.waiting.queuedJob", "Queued job");
    return `${head} · ${j.reasons.length ? j.reasons.join("; ") : say("kit.waiting.tick", "waiting for a tick")}${j.selfClearing ? `; ${say("kit.waiting.selfClearing", "resumes by itself")}` : ""}`;
  }).join("\n");
  return make(kind, detail, tr);
}

// The chip kind of a refusal comes from the typed reasons, so it is the same in every language.
export function issueWaiting(p: {
  paused?: { closing?: boolean; text: string } | null; jobs?: readonly QueuedJob[]; refusal?: StartRefusal | null;
}, tr: Tr = english): Waiting | null {
  if (p.paused) return make(p.paused.closing ? "closing" : "paused", p.paused.text, tr);
  const queued = fromJobs(p.jobs ?? [], tr);
  if (queued) return queued;
  if (!p.refusal) return null;
  // The most blocking reason names the chip, the rest stay in the detail.
  const kinds: string[] = p.refusal.reasons.map((r) => r.kind);
  const kind = ORDER.find((k) => k !== "queued" && kinds.includes(k)) ?? "cant-start";
  return make(kind, refusalText(p.refusal, tr), tr);
}
