// The run state pill and the "started by" word, in the board language. panel.ts re-exports them.
// Like the other helpers of shared/panel.ts, each takes an optional `Translate` as its last parameter (default: English).
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import type { RunRow } from "./panel.ts";

const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);

// The state pill: word plus icon. family: a client/tint.ts state family name; outline: a status token
// drawn as a 1px outline and text; neither: muted.
export type Pill = { word: string; icon: string; family?: "working" | "blocked" | "ready"; outline?: "statusDanger" };
export function runPill(state: string, run?: Pick<RunRow, "queueReason" | "userWaitSuspended"> | null, tr: Translate = ENGLISH): Pill {
  if (state === "waiting" && run?.userWaitSuspended) {
    return run.userWaitSuspended.pendingResume
      ? { word: say(tr, "kit.panel.status.run.queuedResume", "queued: resume"), icon: "Clock", family: "ready" }
      : { word: say(tr, "kit.panel.status.run.suspendedWaiting", "suspended: waiting on you"), icon: "Hand", family: "blocked" };
  }
  if (state === "suspended" && run?.queueReason?.kind === "stale-credentials") return { word: say(tr, "kit.panel.status.run.queuedStale", "queued: stale credentials"), icon: "Clock", family: "ready" };
  const pill = Object.hasOwn(RUN_PILLS, state) ? RUN_PILLS[state]! : { icon: "Circle" };
  const english = pill.word ?? state;
  const key = Object.hasOwn(RUN_WORD_KEYS, state) ? RUN_WORD_KEYS[state] : undefined;
  return { ...pill, word: key ? say(tr, key, english) : english };
}
// The message of each run state word; a state with none shows as the engine wrote it.
const RUN_WORD_KEYS: Record<string, KitMessageKey> = {
  queued: "kit.panel.status.run.queued", starting: "kit.panel.status.run.starting", running: "kit.panel.status.run.running",
  waiting: "kit.panel.status.run.waitingOnYou", suspended: "kit.panel.status.run.queuedQuota", lost: "kit.panel.status.run.lost",
  no_report: "kit.panel.status.run.noReport", failed: "kit.panel.status.run.failed", ended: "kit.panel.status.run.ended",
  reported: "kit.panel.status.run.reported", published: "kit.panel.status.run.published", recorded: "kit.panel.status.run.done",
  cancelled: "kit.panel.status.run.cancelled",
};
const RUN_PILLS: Record<string, Omit<Pill, "word"> & { word?: string }> = {
  queued: { icon: "Clock", family: "ready" }, starting: { icon: "Clock", family: "ready" },
  running: { word: "running", icon: "Activity", family: "working" },
  waiting: { word: "waiting on you", icon: "Hand", family: "blocked" },
  suspended: { word: "queued: quota", icon: "Clock", family: "ready" },
  lost: { word: "lost", icon: "CircleDashed", outline: "statusDanger" },
  no_report: { word: "no report", icon: "FileX", outline: "statusDanger" },
  failed: { word: "failed", icon: "CircleX", outline: "statusDanger" },
  ended: { icon: "Hourglass" }, reported: { icon: "Hourglass" },
  published: { word: "published", icon: "Check" },
  recorded: { word: "done", icon: "Check" },
  cancelled: { word: "cancelled", icon: "Ban" },
};
export function startedByText(r: RunRow, me: string | null, tr: Translate = ENGLISH): string {
  const s = r.startedBy;
  if (!s || s.kind === "engine") return say(tr, "kit.panel.status.startedBy.engine", "engine");
  if (s.by && s.by === me) return say(tr, "kit.panel.status.startedBy.you", "you");
  if (s.kind === "overseer" || s.kind === "supervisor") {
    return s.by ? say(tr, "kit.panel.status.startedBy.supervisorBy", `supervisor ${s.by}`, { by: s.by }) : say(tr, "kit.panel.status.startedBy.supervisor", "supervisor");
  }
  return s.by ?? s.kind;
}
