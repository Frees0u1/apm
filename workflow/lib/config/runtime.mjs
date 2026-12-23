// The runtime layer as the commands read it. The engine's admit() reads pauses (dispatch-wide, or one
// provider's: a rate-limit cooldown is a provider pause with an end), holds and deferrals (engine/admit.mjs
// runtimeGates). `apm-flow pool` and Backlog promotion read the dispatch-wide pause and deferrals here.
// Readers never throw: a broken runtime.json must not stop those commands. They warn on stderr instead (once per
// message), and every write refuses until the file is fixed (ConfigStore.readRuntime).
import path from "node:path";
import { repoSlug } from "../state.mjs";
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

// Whether a label condition {labelled: "<glob>"} is met by an issue's labels.
export const conditionMet = (until, labels = []) =>
  Boolean(until && typeof until === "object" && until.labelled && labels.some((l) => path.matchesGlob(String(l).replace(/\//g, "∕"), until.labelled.replace(/\//g, "∕"))));

const labelNames = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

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

// One line per entry, for runtime ls and the kind-specific lists.
export function describeEntry(e) {
  const until = e.until == null ? "" : typeof e.until === "string" ? ` until ${e.until}` : ` until labelled ${e.until.labelled}`;
  const what =
    e.kind === "override" ? `${e.key} = ${JSON.stringify(e.value)}`
    : e.kind === "pause" ? (e.provider ? `dispatch on ${e.provider} paused` : e.hard ? `dispatch off (hard off${e.stopped?.length ? `, ${e.stopped.length} stopped` : ""})` : e.noNew ? "dispatch finishing in-flight (no new work)" : e.drain ? "dispatch draining" : "dispatch paused")
    : e.kind === "defer" ? `#${e.issue} deferred`
    : e.kind === "hold" && e.paused ? `#${e.issue}${e.pr ? ` and PR #${e.pr}` : ""} paused${e.waitFor?.length ? ` waiting for ${e.waitFor.map((n) => `#${n}`).join(", ")} to complete` : ""}${e.stopped?.length ? ` (${e.stopped.length} run${e.stopped.length === 1 ? "" : "s"} stopped)` : ""}`
    : e.kind === "hold" ? `${e.pr ? `PR #${e.pr}` : `#${e.issue}`} held${e.release ? ` until ${e.release.signal}${e.release.target ? ` #${e.release.target}` : ""}` : ""}`
    : e.kind === "rule" ? `rule: ${e.text}`
    : e.kind === "drain" ? `${e.provider} draining: finishes its remaining work outside the profile, takes no new work`
    : e.kind === "unattended-allow" ? `unattended-allow for ${e.run ? `run ${e.run}` : `every ${e.role}`} (the broker approves what is not denied)`
    : e.kind;
  return `${e.id}  ${what}${until}  (${e.by}${e.reason ? `: ${e.reason}` : ""})`;
}
