import { keyOf, type Issue } from "./contracts.ts";

// The Tasks tab's Trackers section: every epic and every standalone split parent (a Blocked parent with a task breakdown)
// goes to `trackers`, by repository then issue number. A split item that is an epic item shows on its epic card with its
// child progress, so it gets no tracker card of its own. An epic item whose state is Backlog or the blocked label shows only
// on its epic card (hidden from the columns); an epic item in any other state stays in its column too. An epic item matches
// its epic by repository first, since numbers repeat across repositories. With no epic and no breakdown data, nothing is a
// tracker and nothing is hidden, so older data stays in its state columns.
export function splitTrackers<T extends Pick<Issue, "repo" | "number" | "state" | "epic" | "breakdown">>(
  issues: readonly T[], blockedLabels: readonly string[], backlog = "Backlog",
): { trackers: T[]; rest: T[] } {
  const items = new Set<string>();
  const hidden = new Set<string>();
  for (const i of issues) {
    for (const it of i.epic?.items ?? []) {
      const k = keyOf({ repo: i.repo, number: it.number });
      items.add(k);
      if (it.state === backlog || blockedLabels.includes(it.state)) hidden.add(k);
    }
  }
  const trackers: T[] = [];
  const rest: T[] = [];
  for (const i of issues) {
    const k = keyOf(i);
    if (i.epic || (i.breakdown && !items.has(k))) trackers.push(i);
    else if (!hidden.has(k)) rest.push(i);
  }
  trackers.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
  return { trackers, rest };
}
