// The For you tab's Supervisor today (docs/design.md section 9): what the supervisor did on the board machine's local day, from
// `apm-flow supervisor summary`. Six counts in one pressable card; a press opens a popup with the process-defect issues it filed.
// It reads on its own (`apm.supervisor.summary`), so it never holds back Needs you or In flight.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { supervisorSummary, type SupervisorDay as Day } from "../shared/contracts";
import { Group, Title } from "./panel-kit";
import { InlineError, msg, open, Press, Sheet, Skeleton, TABULAR, useUi } from "./kit";
import { radius, space, type } from "./tokens";
import { timeRpc } from "./useTabTiming";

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

type Figure = { key: string; label: string; value: number };
const supervisorFigures = (d: Day): Figure[] => [
  { key: "swaps", label: "Swaps", value: d.swaps },
  { key: "perm-ok", label: "Permissions approved", value: d.permissions.approved },
  { key: "perm-up", label: "Permissions escalated", value: d.permissions.escalated },
  { key: "code-ok", label: "Code approved", value: d.code.approved },
  { key: "code-up", label: "Code escalated", value: d.code.escalated },
  { key: "defects", label: "Defects", value: d.defects.length },
];

function Figures({ day }: { day: Day }) {
  const { c, compact } = useUi();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: space[3], columnGap: space[2] }}>
      {supervisorFigures(day).map((f) => (
        <View key={f.key} style={{ flexBasis: compact ? "30%" : "15%", flexGrow: 1, minWidth: 88, gap: space[1] }}>
          <Text style={{ ...type.section, fontVariant: TABULAR, color: f.key === "defects" && f.value > 0 ? c.statusWarning : c.foreground }}>{f.value}</Text>
          <Text numberOfLines={2} style={{ ...type.caption, color: c.foregroundMuted }}>{f.label}</Text>
        </View>
      ))}
    </View>
  );
}

function DefectsSheet({ repo, day, openState, onOpenChange, error }: { repo: string; day: Day; openState: boolean; onOpenChange(open: boolean): void; error: ReactNode }) {
  const { c } = useUi();
  return (
    <Sheet title="Supervisor defects today" open={openState} onOpenChange={onOpenChange} contentContainerStyle={{ gap: space[2] }}>
      {error}
      {day.defects.length ? day.defects.map((d) => (
        <Press key={d.issue} accessibilityRole="link" accessibilityLabel={`Open issue #${d.issue} on GitHub: ${d.title}`} onPress={() => open(issueUrl(repo, d.issue))}
          style={{ minHeight: 44, justifyContent: "center", paddingVertical: space[1] }}>
          <Text numberOfLines={3} style={{ ...type.title, color: c.foreground }}>
            <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{d.issue}  </Text>{d.title || "Untitled"}
          </Text>
        </Press>
      )) : <Text style={{ ...type.body, color: c.foregroundMuted }}>No process defects today</Text>}
    </Sheet>
  );
}

export function SupervisorDay({ repo }: { repo: string }) {
  const read = useRpc(supervisorSummary);
  const [popup, setPopup] = useState(false);
  const q = useQuery({
    queryKey: [...SUPERVISOR_DAY_KEY, repo],
    queryFn: async () => {
      const r = await timeRpc(supervisorSummary, () => read({ repo, refresh: forceNext || undefined }), FOR_YOU_VIEW);
      // A failed summary is an error with its message, so Retry reads again.
      if (r.status === "error") throw new Error(r.message);
      return r;
    },
    refetchInterval: REFRESH_MS,
  });
  const shell = { gap: space[2], marginTop: space[3] } as const;
  if (q.error && !q.data) {
    return (
      <View style={shell}>
        <Title text="Supervisor today" />
        <InlineError text={`Couldn't read the supervisor summary: ${msg(q.error)}`} onRetry={() => void refreshSupervisorDay(q.refetch)} retryLabel="Retry Supervisor today" />
      </View>
    );
  }
  if (!q.data) return <View style={shell}><Title text="Supervisor today" /><Skeleton h={72} r={radius.panel} /></View>;
  // No checkout of this repository on this host: nothing to read, so the section is left out (as Stats says it in its own tab).
  if (q.data.status !== "ok") return null;
  const day = q.data.day;
  // A later read failed: the last counts stay, with the error and Retry under them and in the popup.
  const stale = q.error ? <InlineError text={`Couldn't refresh the supervisor summary: ${msg(q.error)}`} onRetry={() => void refreshSupervisorDay(q.refetch)} retryLabel="Retry Supervisor today" /> : null;
  return (
    <View style={shell}>
      <Title text="Supervisor today" />
      <Group>
        <Press accessibilityRole="button" accessibilityLabel={`Supervisor today: ${supervisorFigures(day).map((f) => `${f.value} ${f.label.toLowerCase()}`).join(", ")}. Open the defect list`}
          onPress={() => setPopup(true)} style={{ paddingHorizontal: space[4], paddingVertical: space[3], minHeight: 44 }}>
          <Figures day={day} />
        </Press>
      </Group>
      {stale}
      <DefectsSheet repo={repo} day={day} openState={popup} onOpenChange={setPopup} error={stale} />
    </View>
  );
}
