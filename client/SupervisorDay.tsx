// The For you tab's Supervisor today (docs/design.md section 9): what the supervisor did on the report day (the calendar day of the report time zone), from
// `apm-flow supervisor summary`. Six counts in one pressable card; a press opens a popup with the process-defect issues it filed.
// It reads on its own (`apm.supervisor.summary`), so it never holds back Needs you or In flight.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { supervisorSummary, type SupervisorDay as Day } from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { Group, Title } from "./panel-kit";
import { InlineError, msg, open, Press, Sheet, Skeleton, TABULAR, useUi } from "./kit";
import { radius, space, type } from "./tokens";
import { keptOptions, keptSince, readKept } from "./kept-read";
import { KeptMark } from "./KeptMark";
import { pickDay, staleDay } from "./report-day.ts";
import { useReportDay } from "./useReportDay.ts";

const FOR_YOU_VIEW: readonly string[] = ["reviews"];
export const SUPERVISOR_DAY_KEY = ["apm", "supervisor-day"] as const;
const REFRESH_MS = 60_000;

// A refresh the user asked for (the toolbar, a pull, Retry) skips the server's 60 s cache; the plain poll keeps it.
let forceNext = false;
export function refreshSupervisorDay(run: () => Promise<unknown>) {
  forceNext = true;
  return run().finally(() => { forceNext = false; });
}

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`;

type Figure = { key: string; labelKey: MessageKey; value: number };
const supervisorFigures = (d: Day): Figure[] => [
  { key: "swaps", labelKey: "supervisor.day.swaps", value: d.swaps },
  { key: "perm-ok", labelKey: "supervisor.day.permApproved", value: d.permissions.approved },
  { key: "perm-up", labelKey: "supervisor.day.permEscalated", value: d.permissions.escalated },
  { key: "code-ok", labelKey: "supervisor.day.codeApproved", value: d.code.approved },
  { key: "code-up", labelKey: "supervisor.day.codeEscalated", value: d.code.escalated },
  { key: "defects", labelKey: "supervisor.day.defects", value: d.defects.length },
];

function Figures({ day }: { day: Day }) {
  const { c, compact } = useUi();
  const t = useT();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: space[3], columnGap: space[2] }}>
      {supervisorFigures(day).map((f) => (
        <View key={f.key} style={{ flexBasis: compact ? "30%" : "15%", flexGrow: 1, minWidth: 88, gap: space[1] }}>
          <Text style={{ ...type.section, fontVariant: TABULAR, color: f.key === "defects" && f.value > 0 ? c.statusWarning : c.foreground }}>{f.value}</Text>
          <Text numberOfLines={2} style={{ ...type.caption, color: c.foregroundMuted }}>{t(f.labelKey)}</Text>
        </View>
      ))}
    </View>
  );
}

function DefectsSheet({ repo, day, openState, onOpenChange, error }: { repo: string; day: Day; openState: boolean; onOpenChange(open: boolean): void; error: ReactNode }) {
  const { c } = useUi();
  const t = useT();
  return (
    <Sheet title={t("supervisor.day.defectsTitle")} open={openState} onOpenChange={onOpenChange} contentContainerStyle={{ gap: space[2] }}>
      {error}
      {day.defects.length ? day.defects.map((d) => (
        <Press key={d.issue} accessibilityRole="link" accessibilityLabel={t("supervisor.day.openIssue", { n: d.issue, title: d.title })} onPress={() => open(issueUrl(repo, d.issue))}
          style={{ minHeight: 44, justifyContent: "center", paddingVertical: space[1] }}>
          <Text numberOfLines={3} style={{ ...type.title, color: c.foreground }}>
            <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{d.issue}  </Text>{d.title || t("common.untitled")}
          </Text>
        </Press>
      )) : <Text style={{ ...type.body, color: c.foregroundMuted }}>{t("supervisor.day.noDefects")}</Text>}
    </Sheet>
  );
}

export function SupervisorDay({ repo }: { repo: string }) {
  const t = useT();
  const read = useRpc(supervisorSummary);
  const [popup, setPopup] = useState(false);
  const { waiting, zone, start } = useReportDay();
  const since = new Date(start).toISOString();
  // The key holds the zone and the day start: a new day or a changed zone is another query, so no answer of the old day shows
  // for it. The prefix SUPERVISOR_DAY_KEY still reaches every one of them (a manual refresh).
  const key = [...SUPERVISOR_DAY_KEY, repo, zone ?? "", since] as const;
  const q = useQuery({
    queryKey: key,
    enabled: !waiting,
    queryFn: async (ctx) => {
      // The server names the day it counted in `day.since`. If that is not the day asked for (the day or the zone changed
      // during the read), read once more, past the server's cache; a day the zone says is current is never kept.
      const asked = async () => {
        const first = await read({ repo, refresh: forceNext || undefined });
        return first.status === "ok" && staleDay(first.day.since, since) ? read({ repo, refresh: true }) : first;
      };
      const r = await readKept(ctx, { repo, contract: supervisorSummary, views: FOR_YOU_VIEW, good: (v) => v.status === "ok" && !staleDay(v.day.since, since) }, asked);
      // A failed summary is an error with its message, so Retry reads again.
      if (r.status === "error") throw new Error(r.message);
      return r;
    },
    refetchInterval: REFRESH_MS,
    ...keptOptions({ key, repo, name: supervisorSummary.name, schema: supervisorSummary.output, staleMs: 0, pick: pickDay(since) }),
  });
  const keptAt = keptSince(key, q);
  const shell = { gap: space[2], marginTop: space[3] } as const;
  if (waiting) return <View style={shell}><Title text={t("supervisor.day.title")} /><Skeleton h={72} r={radius.panel} /></View>;
  if (q.error && !q.data) {
    return (
      <View style={shell}>
        <Title text={t("supervisor.day.title")} />
        <InlineError text={t("supervisor.day.readFailed", { error: msg(q.error) })} onRetry={() => void refreshSupervisorDay(q.refetch)} retryLabel={t("supervisor.day.retry")} />
      </View>
    );
  }
  if (!q.data) return <View style={shell}><Title text={t("supervisor.day.title")} /><Skeleton h={72} r={radius.panel} /></View>;
  // No checkout of this repository on this host: nothing to read, so the section is left out (as Stats says it in its own tab).
  if (q.data.status !== "ok") return null;
  const day = q.data.day;
  // A later read failed: the last counts stay, with the error and Retry under them and in the popup.
  const stale = q.error ? <InlineError text={t("supervisor.day.refreshFailed", { error: msg(q.error) })} onRetry={() => void refreshSupervisorDay(q.refetch)} retryLabel={t("supervisor.day.retry")} /> : null;
  return (
    <View style={shell}>
      <Title text={t("supervisor.day.title")} />
      <KeptMark at={keptAt} inset={false} />
      <Group>
        <Press accessibilityRole="button" accessibilityLabel={t("supervisor.day.summary", { figures: supervisorFigures(day).map((f) => `${f.value} ${t(f.labelKey).toLowerCase()}`).join(", ") })}
          onPress={() => setPopup(true)} style={{ paddingHorizontal: space[4], paddingVertical: space[3], minHeight: 44 }}>
          <Figures day={day} />
        </Press>
      </Group>
      {stale}
      <DefectsSheet repo={repo} day={day} openState={popup} onOpenChange={setPopup} error={stale} />
    </View>
  );
}
