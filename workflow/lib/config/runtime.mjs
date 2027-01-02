// The runtime layer as the commands read it. The engine's admit() reads pauses (dispatch-wide, or one
// provider's: a rate-limit cooldown is a provider pause with an end), holds and deferrals (engine/admit.mjs
// runtimeGates). `apm-flow pool` and Backlog promotion read the dispatch-wide pause and deferrals here.
// Readers never throw: a broken runtime.json must not stop those commands. They warn on stderr instead (once per
// message), and every write refuses until the file is fixed (ConfigStore.readRuntime).
import path from "node:path";
import { repoSlug } from "../state.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { legacyNamesOf } from "../../../shared/state-alias.mjs";
import { ConfigStore } from "./store.mjs";
import { MemoMap } from "../memo-map.mjs";

export const storeFor = (root, opts = {}) => new ConfigStore({ root, slug: repoSlug(root), ...opts });

// Bounded: a message the cap dropped can warn one more time.
const warned = new MemoMap(256);
export function warnOnce(message, write = (m) => process.stderr.write(m)) {
  if (warned.has(message)) return;
  warned.set(message, true);
  write(`apm-flow: warning: ${message}\n`);
}

const safe = (fn, fallback, warn = warnOnce) => {
  try {
    return fn();
  } catch (e) {
    warn(`runtime entries not applied: ${e.message}`);
    return fallback;
  }
};

// The active dispatch-wide pause entry (no provider), or null.
export const dispatchPause = (root, { warn, ...opts } = {}) => safe(() => storeFor(root, opts).runtime({ kind: "pause" }).find((e) => !e.provider) ?? null, null, warn);

// Whether a label condition {labelled: "<glob>"} is met by an issue's labels. A label that has an old name
// (shared/state-alias.mjs) also matches by that name, so a condition stored with the old name keeps working.
export const conditionMet = (until, labels = []) =>
  Boolean(until && typeof until === "object" && until.labelled && labels.flatMap((l) => [l, ...legacyNamesOf(String(l))]).some((l) => path.matchesGlob(String(l).replace(/\//g, "∕"), until.labelled.replace(/\//g, "∕"))));


// Issue numbers deferred in the runtime layer. With issues (from GitHub), a deferral whose label condition is met no
// longer counts, so stale deferrals clear themselves.
export function deferredIssues(root, { issues = null, warn, ...opts } = {}) {
  return safe(() => {
    const byNumber = new Map((issues || []).map((i) => [i.number, i]));
    const out = new Set();
    for (const e of storeFor(root, opts).runtime({ kind: "defer" })) {
      const issue = byNumber.get(e.issue);
      if (issue && conditionMet(e.until, labelNames(issue))) continue;
      out.add(e.issue);
    }
    return out;
  }, new Set(), warn);
}

// The paused work among a store's runtime entries (engine/work.mjs): who paused it, when and why, and the runs it
// stopped. Unreadable records show none.
export const pausedWork = (store) =>
  safe(() => store.runtime({ kind: "hold" }), [], undefined).filter((e) => e.paused).map((e) => ({ issue: e.issue, pr: e.pr ?? null, by: e.by, at: e.at, reason: e.reason ?? "", ...(e.waitFor?.length ? { waitFor: e.waitFor } : {}), stopped: (e.stopped ?? []).length }));

const describeUntil = (until) => {
  if (until == null) return "";
  return typeof until === "string" ? ` until ${until}` : ` until labelled ${until.labelled}`;
};

// The first matching state of a pause entry names it, from the most to the least specific.
function describePause(e) {
  if (e.provider) return `dispatch on ${e.provider} paused`;
  if (e.hard) return `dispatch off (hard off${e.stopped?.length ? `, ${e.stopped.length} stopped` : ""})`;
  if (e.noNew) return "dispatch finishing in-flight (no new work)";
  return e.drain ? "dispatch draining" : "dispatch paused";
}

function describePausedHold(e) {
  const pr = e.pr ? ` and PR #${e.pr}` : "";
  const waiting = e.waitFor?.length ? ` waiting for ${e.waitFor.map((n) => `#${n}`).join(", ")} to complete` : "";
  const stopped = e.stopped?.length ? ` (${e.stopped.length} run${e.stopped.length === 1 ? "" : "s"} stopped)` : "";
  return `#${e.issue}${pr} paused${waiting}${stopped}`;
}

function describeHeldWork(e) {
  const release = e.release ? ` until ${e.release.signal}${e.release.target ? ` #${e.release.target}` : ""}` : "";
  return `${e.pr ? `PR #${e.pr}` : `#${e.issue}`} held${release}`;
}

const ENTRY_TEXT = {
  override: (e) => `${e.key} = ${JSON.stringify(e.value)}`,
  pause: describePause,
  defer: (e) => `#${e.issue} deferred`,
  hold: (e) => (e.paused ? describePausedHold(e) : describeHeldWork(e)),
  rule: (e) => `rule: ${e.text}`,
  drain: (e) => `${e.provider} draining: finishes its remaining work outside the profile, takes no new work`,
  "unattended-allow": (e) => `unattended-allow for ${e.run ? `run ${e.run}` : `every ${e.role}`} (the broker approves what is not denied)`,
};

// One line per entry, for runtime ls and the kind-specific lists.
export function describeEntry(e) {
  const what = Object.hasOwn(ENTRY_TEXT, e.kind) ? ENTRY_TEXT[e.kind](e) : e.kind;
  return `${e.id}  ${what}${describeUntil(e.until)}  (${e.by}${e.reason ? `: ${e.reason}` : ""})`;
}
