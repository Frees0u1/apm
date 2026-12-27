// The history of one follow-up's reports. A compact For you feed carries only the latest report, so the report view loads the
// rest with `apm.follow-up.reports` when it opens. The latest report from the feed shows at once; a failed load keeps it.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { followUpReports } from "../shared/contracts";
import type { FollowUpRow } from "../shared/panel.ts";
import { errorText } from "./format";
import { historyState, latestReport, needsHistoryLoad, type HistoryLoaded } from "./follow-ups";
import { useLatest } from "./useLatest";

export function useFollowUpHistory(repo: string, f: FollowUpRow) {
  const fetchReports = useLatest(useRpc(followUpReports));
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<HistoryLoaded | null>(null);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  const enabled = needsHistoryLoad(f);
  // A new latest report loads the history again; Retry does too.
  const key = `${repo}\0${f.id}\0${latestReport(f)?.at ?? ""}\0${attempt}`;

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetchReports.current({ repo, id: f.id }).then(
      (res) => {
        if (!live) return;
        setFailed(null);
        setLoaded({ repo, id: f.id, key, reports: res.reports });
      },
      (err: unknown) => {
        if (!live) return;
        setFailed({ key, error: errorText(err instanceof Error ? err.message : String(err)) });
      },
    );
    return () => { live = false; };
  }, [enabled, repo, f.id, key, fetchReports]);

  return { ...historyState({ repo, f, key, loaded, failed }), retry: () => setAttempt((n) => n + 1) };
}
