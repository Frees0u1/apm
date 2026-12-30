// The cache rules of the board preferences (language and time zone). Free of host imports, so a node test runs them.
import type { z } from "zod";
import type { preferencesGet } from "../shared/contracts";

export const PREFERENCES_KEY = ["apm", "preferences"] as const;

export type Preferences = z.infer<typeof preferencesGet.output>;
type Cache = { cancelQueries(f: { queryKey: readonly unknown[]; exact?: boolean }): Promise<unknown>; invalidateQueries(f: { queryKey: readonly unknown[]; exact?: boolean }): Promise<unknown>; setQueryData(key: readonly unknown[], data: (old: Preferences | undefined) => Preferences): unknown };

// A saved preference replaces its own fields and keeps every other field of the cached entry. `timeZone: null` is a reset:
// the effective zone is the host zone again. The answer of the write is the newest fact, so a read that is still in flight
// is cancelled first: it was started before the write and must not put the old value back. A new read follows the write.
export async function applyPreferenceWrite(qc: Cache, patch: { language?: string; timeZone?: string | null }): Promise<void> {
  await qc.cancelQueries({ queryKey: PREFERENCES_KEY, exact: true });
  qc.setQueryData(PREFERENCES_KEY, (old) => {
    const next: Preferences = { language: null, ...old };
    if (patch.language !== undefined) {
      next.language = patch.language;
      delete next.needsMigration;
    }
    if (patch.timeZone === null) {
      if (next.hostTimeZone !== undefined) next.timeZone = next.hostTimeZone;
      next.timeZoneSource = "host-zone";
    } else if (patch.timeZone !== undefined) {
      next.timeZone = patch.timeZone;
      next.timeZoneSource = "settings";
    }
    return next;
  });
  // The cancelled read may have carried a change from the CLI (for example the language). Read both fields again.
  await qc.invalidateQueries({ queryKey: PREFERENCES_KEY, exact: true });
}
