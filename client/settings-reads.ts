// The two configuration reads of Settings: the configuration (Run settings, Permissions) and the key list (Sources, Repository, Kit).
// Each page runs its own read and only watches the other. When both are in the cache and settled, and their revisions differ (a
// profile switch between the two reads), both read again, and the page shows no value from the pair until then. A pair that
// differs in the same way after that read is shown as it is, so a fault in one read never holds the page. A read in flight is
// never a mismatch: after a write, the two reads land one after the other.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { configGet, configKeys } from "../shared/contracts";
import { configKeysKey, configViewKey, keysFor, readsDiffer, viewFor } from "./settings-layout";

export function useConfigReads(repo: string, own: "view" | "keys") {
  const getView = useRpc(configGet);
  const getKeys = useRpc(configKeys);
  const view = useQuery({ queryKey: configViewKey(repo), queryFn: () => getView({ repo }), enabled: own === "view" });
  const keys = useQuery({ queryKey: configKeysKey(repo), queryFn: () => getKeys({ repo }), enabled: own === "keys" });
  const v = viewFor(view.data, repo);
  const k = keysFor(keys.data, repo);
  const apart = readsDiffer(v, k) && !view.isFetching && !keys.isFetching;
  const stamp = apart && v && k ? `${v.revision}|${k.revision}` : null;
  // The pair that one more read already ran for.
  const [tried, setTried] = useState<string | null>(null);
  const { refetch: refetchView } = view;
  const { refetch: refetchKeys } = keys;
  useEffect(() => {
    if (!stamp || tried === stamp) return;
    void Promise.all([refetchView(), refetchKeys()]).then(() => setTried(stamp));
  }, [stamp, tried, refetchView, refetchKeys]);
  return { view, keys, v, k, blocked: stamp !== null && tried !== stamp };
}
