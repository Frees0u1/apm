// Runtime entry, hold release and run timeline text helpers, in the board language. panel.ts re-exports them.
// Each helper takes an optional `Translate` as its last parameter (default: English).
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { formatNonBlockingWait } from "./non-blocking.ts";
import { showValue } from "./panel-settings.ts";
import { clock, type RuntimeEntry } from "./panel.ts";

const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);

// What an entry does, as its row's title: `capacity.implementer = 1`, `claude paused`, `#135`, `PR #110`, the rule.
export const runtimeWhat = (e: RuntimeEntry, tr: Translate = ENGLISH): string => RUNTIME_WHAT[e.kind](e, tr);
const RUNTIME_WHAT: Record<RuntimeEntry["kind"], (e: RuntimeEntry, tr: Translate) => string> = {
  override: (e) => `${(e.key ?? "").replace(/^dispatch\./, "")} = ${showValue(e.value)}`,
  pause: (e, tr) => {
    if (e.provider) return say(tr, "kit.panel.holds.what.providerPaused", `${e.provider} paused`, { provider: e.provider });
    if (e.hard) return say(tr, "kit.panel.holds.what.hardOff", "engine off (hard off)");
    if (e.drain) return say(tr, "kit.panel.holds.what.engineDraining", "engine draining");
    return say(tr, "kit.panel.holds.what.dispatchPaused", "dispatch paused");
  },
  defer: (e) => `#${e.issue}`,
  hold: (e) => (e.pr ? `PR #${e.pr}` : `#${e.issue}`),
  rule: (e) => e.text ?? "",
  drain: (e, tr) => {
    const provider = e.provider ?? "";
    return say(tr, "kit.panel.holds.what.providerDraining", `${provider} draining`, { provider });
  },
  "unattended-allow": (e, tr) => {
    if (e.run) return say(tr, "kit.panel.holds.what.unattendedRun", `unattended-allow · run ${e.run}`, { run: e.run });
    if (e.role) return say(tr, "kit.panel.holds.what.unattendedRole", `unattended-allow · ${e.role}`, { role: e.role });
    return say(tr, "kit.panel.holds.what.unattended", "unattended-allow");
  },
};

// The Holds section: a hold that has not expired, against the rest of the runtime entries.
export function splitHolds(entries: RuntimeEntry[]): { holds: RuntimeEntry[]; rest: RuntimeEntry[] } {
  const isHold = (e: RuntimeEntry) => e.kind === "hold" && !e.expired;
  return { holds: entries.filter(isHold), rest: entries.filter((e) => !isHold(e)) };
}

// Who set a hold: "by supervisor after decision d-245".
export const holdWho = (e: RuntimeEntry, tr: Translate = ENGLISH) => (e.decision
  ? say(tr, "kit.panel.holds.whoDecision", `by ${e.by} after decision ${e.decision}`, { by: e.by, decision: e.decision })
  : say(tr, "kit.panel.holds.who", `by ${e.by}`, { by: e.by }));

const holdWork = (e: RuntimeEntry) => (e.pr ? `PR #${e.pr}` : `#${e.issue}`);

// What releasing does and when it is safe, from what the hold records (release signal, time or waitFor); else says none is recorded.
export function holdRelease(e: RuntimeEntry, now: number, tr: Translate = ENGLISH, timeZone?: string): string {
  const work = holdWork(e);
  if (e.release) {
    return e.release.target
      ? say(tr, "kit.panel.holds.release.signalTarget", `Releasing lets the engine start work on ${work} again. Lifts itself when ${e.release.signal} #${e.release.target}.`, { work, signal: e.release.signal, target: e.release.target })
      : say(tr, "kit.panel.holds.release.signal", `Releasing lets the engine start work on ${work} again. Lifts itself when ${e.release.signal}.`, { work, signal: e.release.signal });
  }
  if (typeof e.until === "string") {
    return say(tr, "kit.panel.holds.release.until", `Releasing lets the engine start work on ${work} again. Lifts itself at ${clock(e.until, now, ENGLISH, timeZone)}.`, { work, at: clock(e.until, now, tr, timeZone) });
  }
  if (e.waitFor?.length && !e.closing) {
    const list = e.waitFor.map((n) => `#${n}`).join(", ");
    return say(tr, "kit.panel.holds.release.waitFor", `Releasing lets the engine start work on ${work} again. Resumes when ${list} completes.`, { work, list });
  }
  return say(tr, "kit.panel.holds.release.none", `Releasing lets the engine start work on ${work} again. No release condition recorded.`, { work });
}

export type RunDetail = { run: Record<string, unknown>; events: { at?: string; kind?: string; from?: string | null; to?: string; note?: string; by?: string; decision?: string; rule?: string; subject?: string; answer?: string; provider?: string | null; model?: string | null; why?: string; thresholdMinutes?: number; reason?: string }[] };
type RunEvent = RunDetail["events"][number];

const EVENT_TEXT: Record<string, (e: RunEvent, tr: Translate) => string> = {
  "run.created": (e, tr) => {
    const target = e.provider ? `${e.provider}${e.model ? ` (${e.model})` : ""}` : null;
    const base = target
      ? say(tr, "kit.panel.runs.event.createdOn", `created on ${target}`, { target })
      : say(tr, "kit.panel.runs.event.created", "created");
    return e.why ? `${base} · ${e.why}` : base;
  },
  run: (e) => `${e.from ? `${e.from} → ` : ""}${e.to}${e.note ? ` · ${e.note}` : ""}`,
  permission: (e, tr) => {
    const decision = e.decision ?? "";
    const subject = e.subject ?? "";
    return e.decision === "deny" && e.rule
      ? say(tr, "kit.panel.runs.event.permissionRule", `permission ${decision}: ${subject} (${e.rule})`, { decision, subject, rule: e.rule })
      : say(tr, "kit.panel.runs.event.permission", `permission ${decision}: ${subject}`, { decision, subject });
  },
  "permission.answer": (e, tr) => {
    const by = e.by ?? "";
    const answer = e.answer ?? "";
    const subject = e.subject ?? "";
    return say(tr, "kit.panel.runs.event.permissionAnswer", `${by} answered ${answer}: ${subject}`, { by, answer, subject });
  },
  "non-blocking.suspend": (e, tr) => {
    if (e.thresholdMinutes) {
      const wait = formatNonBlockingWait(e.thresholdMinutes);
      return say(tr, "kit.panel.runs.event.suspendAfter", `suspended waiting on you after ${wait} (slot released)`, { wait });
    }
    return say(tr, "kit.panel.runs.event.suspend", "suspended waiting on you (slot released)");
  },
  "non-blocking.resume": (e, tr) => (e.answer
    ? say(tr, "kit.panel.runs.event.resumeAnswer", `resumed after answer (${e.answer})`, { answer: e.answer })
    : say(tr, "kit.panel.runs.event.resume", "resumed after answer")),
  "non-blocking.clear": (e, tr) => (e.reason
    ? say(tr, "kit.panel.runs.event.clearReason", `suspension cleared (${e.reason})`, { reason: e.reason })
    : say(tr, "kit.panel.runs.event.clear", "suspension cleared")),
  "run.cancel": (e, tr) => say(tr, "kit.panel.runs.event.cancel", `cancelled by ${e.by ?? ""}`, { by: e.by ?? "" }),
  "run.retry": (e, tr) => say(tr, "kit.panel.runs.event.retry", `retry queued by ${e.by ?? ""}`, { by: e.by ?? "" }),
};

export const eventText = (e: RunEvent, tr: Translate = ENGLISH) => (e.kind !== undefined && Object.hasOwn(EVENT_TEXT, e.kind) ? EVENT_TEXT[e.kind]!(e, tr) : e.kind ?? "");

// The row's action word: rules are marked done, deferrals undone, the rest released.
export function runtimeAction(e: RuntimeEntry, tr: Translate = ENGLISH): string {
  if (e.kind === "rule") return say(tr, "kit.panel.holds.action.done", "Done");
  if (e.kind === "defer") return say(tr, "kit.panel.holds.action.undefer", "Undefer");
  return say(tr, "kit.panel.holds.action.release", "Release");
}
