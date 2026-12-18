import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { configGet, configRows, repoFormats, repoWorkflows, showValue, unblockTarget } from "../shared/contracts";
import { REPOSITORY_GROUP, SourceBadge } from "./ApmSettings";
import { Btn, LoadError, MONO, open, SettingGroup, SettingRow, Skeleton, useUi } from "./kit";
import { space, type } from "./tokens";

// About (docs/design.md 2.4.2): one step from Settings, read-only. The workflow values in effect per repository, and where
// they come from. Settings keeps its form mounted behind this view, so Back returns to an unsaved draft.
export function About({ onBack, pad, repo }: { onBack(): void; pad: number; repo: string }) {
  const { c } = useUi();
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label="Settings" a11y="Back to Settings" onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>About</Text>
          </View>
          <Workflows />
          <RepositoryValues repo={repo} />
        </View>
      </ScrollView>
    </View>
  );
}

// The values the selected repository sets in its shared config, read-only, each with where it comes from. They change by PR.
function RepositoryValues({ repo }: { repo: string }) {
  const { c } = useUi();
  const get = useRpc(configGet);
  const q = useQuery({ queryKey: ["apm", "config", repo], queryFn: () => get({ repo }) });
  const rows = useMemo(() => (q.data ? configRows(q.data).get(REPOSITORY_GROUP) ?? [] : []), [q.data]);
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what={`the repository values of ${repo}`} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <SettingGroup title={`From the repository · ${repo} · change by PR`}>
      {rows.length ? rows.map((r) => (
        <SettingRow key={r.key} label={r.key} mono wrapLabel badge={<SourceBadge source={r.source} />}>
          <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{showValue(r.value)}</Text>
        </SettingRow>
      )) : <SettingRow label="Values"><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>None</Text></SettingRow>}
    </SettingGroup>
  );
}

// Read-only: the workflow values in effect per repository, and where they come from.
function Workflows() {
  const { c } = useUi();
  const fetch = useRpc(repoWorkflows);
  const fetchFormats = useRpc(repoFormats);
  const q = useQuery({ queryKey: ["apm", "workflows"], queryFn: () => fetch({}) });
  const formats = useQuery({ queryKey: ["apm", "workflows", "formats"], queryFn: () => fetchFormats({}) });
  const value = (text: string) => <Text selectable style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foreground, fontFamily: MONO }}>{text}</Text>;
  const note = (t: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t}</Text>;
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what="the workflow files" error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      {q.data.workflows.map((w) => {
        const f = formats.data?.formats.find((x) => x.repo === w.repo);
        const source = f ? (f.source === "repository" ? ".github/ISSUE_TEMPLATE" : "the kit's forms") : undefined;
        return (
          <SettingGroup key={w.repo} title={q.data.workflows.length > 1 ? `Workflow · ${w.repo}` : "Workflow"}>
            <SettingRow label="File" error={w.error} trailing={w.file ? <Btn kind="secondary" label="Open" a11y={`Open ${w.file} of ${w.repo}`} onPress={() => open(w.url)} /> : null}>
              {value(w.file ?? "Not configured, using defaults")}
            </SettingRow>
            <SettingRow label="States">{value(w.workflow.stateLabels.join(", "))}</SettingRow>
            <SettingRow label="Unblock to">{value(unblockTarget(w.workflow) ?? "None")}</SettingRow>
            <SettingRow label="Approve own PRs with">{value(w.workflow.selfApprove || "Off")}</SettingRow>
            <SettingRow label="Verdict pattern">{value(w.workflow.verdictPattern)}</SettingRow>
            <SettingRow label="Issue formats" error={f?.error} note={source ? note(`From ${source}`) : null}>
              {value(f ? f.names.join(", ") || "None" : formats.isLoading ? "…" : "Unknown")}
            </SettingRow>
            <SettingRow label="New requests land in" note={w.workflow.intake.state === "Backlog" ? note("Agents may pick these up without a review") : null}>
              {value(w.workflow.intake.state)}
            </SettingRow>
            <SettingRow label="Issue language">{value(w.workflow.intake.language || "Same as the request")}</SettingRow>
          </SettingGroup>
        );
      })}
    </>
  );
}
