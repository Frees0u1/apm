// The board language comes from report.language in settings.yml (preferences.json is the fallback), the same store that sets report.language.
// Read once at start: no file, a failed read or a tag with no catalog leaves English (the i18n lookup falls back).
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { preferencesGet } from "../shared/contracts";
import { setLanguage } from "./i18n";

export const PREFERENCES_KEY = ["apm", "preferences"] as const;

export function useBoardLanguage(): void {
  const get = useRpc(preferencesGet);
  const q = useQuery({ queryKey: PREFERENCES_KEY, queryFn: () => get({}), staleTime: Infinity, retry: false });
  const stored = q.data?.language ?? null;
  useEffect(() => {
    if (q.isSuccess) setLanguage(stored ?? "en");
  }, [q.isSuccess, stored]);
}
