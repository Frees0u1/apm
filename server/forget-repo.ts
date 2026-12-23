// A repository left the board settings: every per-repo map in the server must forget it. This finds the repositories that
// went (in `prev`, not in `next`, compared without regard to case) and calls every forgetter once for each.
export function forgetRemoved(prev: readonly string[], next: readonly string[], forgetters: readonly ((repo: string) => void)[]): void {
  const kept = new Set(next.map((r) => r.toLowerCase()));
  const seen = new Set<string>();
  for (const repo of prev) {
    const key = repo.toLowerCase();
    if (kept.has(key) || seen.has(key)) continue;
    seen.add(key);
    for (const forget of forgetters) forget(repo);
  }
}
