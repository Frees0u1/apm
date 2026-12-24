// Why nothing runs on an issue card right now, as one chip: a short label, an icon, a tone, and the full words in `detail`
// (tooltip / accessibility label). No Node imports: loaded by both client and tests.
//
// One state per card. Precedence, first match wins: paused or closing  >  a queued engine job  >  the reason Start now is refused.
// A PR shows its stage in For you › In flight instead (client/InFlight.tsx).
import type { QueuedJob } from "./panel.ts";

export type WaitingKind = "capacity" | "quota" | "held" | "paused" | "closing" | "queued" | "cant-start";
export type WaitingTone = "danger" | "warning" | "muted";
export type Waiting = { kind: WaitingKind; label: string; icon: string; tone: WaitingTone; detail: string };

const LOOK: Record<WaitingKind, Pick<Waiting, "label" | "icon" | "tone">> = {
  capacity: { label: "Waiting for capacity", icon: "Hourglass", tone: "warning" },
  quota: { label: "Waiting for quota", icon: "Gauge", tone: "warning" },
  held: { label: "Held", icon: "Lock", tone: "muted" },
  paused: { label: "Paused", icon: "Pause", tone: "muted" },
  closing: { label: "Closing", icon: "X", tone: "muted" },
  queued: { label: "Queued", icon: "Clock", tone: "muted" },
  "cant-start": { label: "Can't start", icon: "Ban", tone: "muted" },
};

const make = (kind: WaitingKind, detail: string): Waiting => ({ kind, ...LOOK[kind], detail });

// The kind of a refusal or admission reason, from the words engine admission (admit.mjs) and startWorkRefusal use.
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

function fromJobs(jobs: readonly QueuedJob[]): Waiting | null {
  if (!jobs.length) return null;
  const kinds = jobs.flatMap((j) => (j.reasons.length ? j.reasons.map(reasonKind) : ["queued" as const]));
  const kind = ORDER.find((k) => kinds.includes(k)) ?? "queued";
  const detail = jobs.map((j) => {
    const what = `Queued ${j.phase ?? j.role ?? "job"}`;
    return `${what} · ${j.reasons.length ? j.reasons.join("; ") : "waiting for a tick"}${j.selfClearing ? "; resumes by itself" : ""}`;
  }).join("\n");
  return make(kind, detail);
}

export function issueWaiting(p: {
  paused?: { closing?: boolean; text: string } | null; jobs?: readonly QueuedJob[]; refusal?: string | null;
}): Waiting | null {
  if (p.paused) return make(p.paused.closing ? "closing" : "paused", p.paused.text);
  const queued = fromJobs(p.jobs ?? []);
  if (queued) return queued;
  if (!p.refusal) return null;
  // startWorkRefusal joins every reason with "; ": the most blocking one names the chip, the rest stay in the detail.
  const kinds = p.refusal.split("; ").map(reasonKind);
  const kind = ORDER.find((k) => k !== "queued" && kinds.includes(k)) ?? "cant-start";
  return make(kind, p.refusal);
}
