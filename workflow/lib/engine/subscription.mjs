// A binding's wait is a subscription { signal, target, since, by, why } (docs/workflow.md, engine.md "Subscriptions").
// No imports: status.mjs, waits.mjs and implementers.mjs all read it.
//
//   main-green      the default branch's newest commit has green checks (no target)
//   issue-closed    issue `target` is closed
//   pr-merged       PR `target` is merged
//   pr-closed       PR `target` is closed, merged or not
//   pr-ci-finished  the CI of PR `target`'s head is green or red (not pending, not "no checks yet")
export const SIGNALS = ["main-green", "issue-closed", "pr-merged", "pr-closed", "pr-ci-finished"];
// What kind of number a signal's target is; main-green has none.
export const TARGET_KIND = { "main-green": null, "issue-closed": "issue", "pr-merged": "pr", "pr-closed": "pr", "pr-ci-finished": "pr" };

const positive = (n) => Number.isInteger(n) && n > 0;

// A stored or requested wait as a subscription { signal, target, since, by, why }, or null when it is none. Reads the
// new shape { signal, target } and the old one { on, issue?, pr? }.
export function subscriptionOf(wait) {
  if (!wait || typeof wait !== "object") return null;
  const signal = wait.signal ?? wait.on;
  if (!SIGNALS.includes(signal)) return null;
  const target = signal === "main-green" ? null : (wait.target ?? (TARGET_KIND[signal] === "issue" ? wait.issue : wait.pr) ?? null);
  return { signal, target, since: wait.since, by: wait.by, why: wait.why };
}

// A validated subscription from a request, or throws.
export function checkedSubscription(wait) {
  const sub = subscriptionOf(wait);
  if (!sub) throw new Error(`a wait is on one of ${SIGNALS.join(", ")}`);
  if (sub.signal !== "main-green" && !positive(sub.target)) throw new Error(`a ${sub.signal} wait names ${TARGET_KIND[sub.signal]} as a positive integer`);
  return sub;
}

// `pr-merged:627` or `main-green` (the CLI's --on) as a validated { signal, target }, or throws.
export function parseOn(text) {
  const [signal, n, ...rest] = String(text ?? "").trim().split(":");
  if (rest.length || (n !== undefined && !/^\d+$/.test(n))) throw new Error(`--on reads <signal>[:<number>], a signal is one of ${SIGNALS.join(", ")}`);
  const sub = checkedSubscription({ signal, target: n === undefined ? null : Number(n) });
  return { signal: sub.signal, target: sub.target };
}

// `main-green` or `pr-merged #623`: how a subscription reads in logs, status and the board.
export const subscriptionText = (sub) => (sub.target ? `${sub.signal} #${sub.target}` : sub.signal);
