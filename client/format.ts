// Compact relative age for card metadata: 12m, 5h, 6d, 2w.
export function age(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  if (m < 14 * 1440) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / 10080)}w`;
}

// Picker search: every space-separated term must appear in owner/name, case-insensitive.
export function matchesRepo(name: string, query: string): boolean {
  const n = name.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((t) => n.includes(t));
}

// Enter in the repo picker: the single listed match wins; typed owner/name only when nothing in the list matches.
export function enterChoice(matches: string[], typed: string, typedValid: boolean): string | null {
  if (matches.length === 1) return matches[0];
  return matches.length === 0 && typedValid ? typed : null;
}
