// The board preferences come from settings.yml of the config home (preferences.json is the language fallback): the board
// language (report.language) and the host time zone (report.timeZone). One query holds both, so every reader shows one value.
// A failed read, no file or a tag with no catalog leaves English (the i18n lookup falls back). The query refetches every
// REFRESH_MS, so a CLI change reaches an open board on the next poll. The cache rules are in preferences-cache.ts.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { preferencesGet } from "../shared/contracts";
import { setLanguage } from "./i18n";
import { PREFERENCES_KEY } from "./preferences-cache.ts";
import { REFRESH_MS } from "./refresh.ts";

export { applyPreferenceWrite, PREFERENCES_KEY } from "./preferences-cache.ts";

export function usePreferences() {
  const get = useRpc(preferencesGet);
  return useQuery({ queryKey: PREFERENCES_KEY, queryFn: () => get({}), staleTime: REFRESH_MS, refetchInterval: REFRESH_MS, retry: false });
}

export function useBoardLanguage(): void {
  const q = usePreferences();
  const stored = q.data?.language ?? null;
  useEffect(() => {
    if (q.isSuccess) setLanguage(stored ?? "en");
  }, [q.isSuccess, stored]);
}
