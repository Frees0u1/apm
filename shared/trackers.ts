import { keyOf, type Issue } from "./contracts.ts";

// The Tasks tab's Trackers section: every epic and every standalone split parent (a Blocked parent with a task breakdown)
// goes to `trackers`, by repository then issue number. A split item that is an epic item shows on its epic card with its
// child progress, so it gets no tracker card of its own. An epic item whose own state is Backlog or the blocked label shows
// only on its epic card (hidden from the columns); an epic item in any other state stays in its column too. The item's own
// state decides, not the epic's row, so a move the board just applied hides or shows the card at once; the rows of a
// tracker card take the same current state. An epic item matches its epic by repository first, since numbers repeat across
// repositories. With no epic and no breakdown data, nothing is a tracker and nothing is hidden, so older data stays in its
// state columns.
export function splitTrackers<T extends Pick<Issue, "repo" | "number" | "state" | "epic" | "breakdown">>(
  issues: readonly T[], blockedLabels: readonly string[],
): { trackers: T[]; rest: T[] } {
  const stateOf = new Map(issues.map((i) => [keyOf(i), i.state]));
  const items = new Set<string>();
  for (const i of issues) for (const it of i.epic?.items ?? []) items.add(keyOf({ repo: i.repo, number: it.number }));
  const hidden = (k: string) => {
    const s = stateOf.get(k);
    return s === "Backlog" || (s != null && blockedLabels.includes(s));
  };
  const trackers: T[] = [];
  const rest: T[] = [];
  for (const i of issues) {
    const k = keyOf(i);
    if (i.epic) trackers.push({ ...i, epic: { ...i.epic, items: i.epic.items.map((it) => ({ ...it, state: stateOf.get(keyOf({ repo: i.repo, number: it.number })) ?? it.state })) } });
    else if (i.breakdown && !items.has(k)) trackers.push(i);
    else if (!(items.has(k) && hidden(k))) rest.push(i);
  }
  trackers.sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
  return { trackers, rest };
}
