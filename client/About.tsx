import { useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { aboutView, configGet, configRows, repoFormats, repoWorkflows, showValue, unblockTarget, type AboutGroup, type AboutRepair, type AboutRow, type AboutSource } from "../shared/contracts";
import { REPOSITORY_GROUP, SourceBadge } from "./ApmSettings";
import { Btn, LoadError, MONO, open, SettingGroup, SettingRow, Skeleton, TABULAR, useUi } from "./kit";
import { useT, type MessageKey } from "./i18n";
import { describeTabOpen, formatTabTimingsText, tabTimings, type TabOpenRecord } from "./tab-timings.ts";
import { contentWidth, radius, space, type } from "./tokens";
import { ABOUT_KEY, FORMATS_KEY, refreshAbout, takeFresh, useUserRefresh, WORKFLOWS_KEY } from "./refresh";

// About (docs/design.md 2.4.2): one step from Settings, read-only. What is in effect on this host, where each value comes
// from, what is wrong and which flow repairs it. Settings keeps its form mounted behind this view, so Back returns to an
// unsaved draft. A problem's button opens its repair: Settings (the GitHub or Web board group in view), the Live updates flow or Stats.
export function About({ onBack, onFixGitHub, onFixWeb, onLive, onStats, pad, repo }: { onBack(): void; onFixGitHub(): void; onFixWeb(): void; onLive(): void; onStats(): void; pad: number; repo: string }) {
  const { c, compact } = useUi();
  const t = useT();
  const onRepair = (to: AboutRepair) => {
    if (to === "github") return onFixGitHub();
    if (to === "web") return onFixWeb();
    if (to === "live") return onLive();
    return onStats();
  };
  const toast = useToast();
  const fetch = useRpc(aboutView);
  const q = useQuery({ queryKey: ABOUT_KEY, queryFn: () => fetch({}) });
  const qc = useQueryClient();
  // Refresh asks GitHub again for the workflow files and the issue forms; opening About reuses the server's cache.
  const refresh = useUserRefresh(() => refreshAbout(qc));
  // The tab opens recorded in this session (client/tab-timings.ts), read-only and newest first. They are in the copied diagnostics too.
  const opens = useSyncExternalStore(tabTimings.subscribe, tabTimings.snapshot);
  const copy = () => {
    if (q.data) void copyText([q.data.text, formatTabTimingsText(opens)].filter(Boolean).join("\n\n")).then(() => toast.show(t("settings.about.copied")), () => toast.error(t("settings.about.copyFailed")));
  };
  let groups = <LoadError what={t("settings.about.title")} error={q.error} onRetry={() => void q.refetch()} />;
  if (q.isLoading) groups = <Skeleton h={56} />;
  else if (q.data) {
    groups = (
      <>
        <Group title={t("settings.about.github")} what={t("settings.about.githubWhat")} g={q.data.github} onRepair={onRepair} onRetry={() => void q.refetch()} />
        <Group title={t("settings.about.live")} what={t("settings.about.liveWhat")} g={q.data.live} onRepair={onRepair} onRetry={() => void q.refetch()} />
        <Group title={t("settings.about.repository")} what={t("settings.about.repositoryWhat")} g={q.data.repository} onRepair={onRepair} onRetry={() => void q.refetch()} />
        <Group title={t("settings.about.apm")} what={t("settings.about.apmWhat")} g={q.data.apm} onRepair={onRepair} onRetry={() => void q.refetch()} />
      </>
    );
  }
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={t("settings.about.backLabel")} a11y={t("settings.about.backA11y")} onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("settings.about.title")}</Text>
            <Btn kind="secondary" icon="RefreshCw" label={refresh.refreshing ? t("common.refreshing") : t("common.refresh")} a11y={t("settings.about.refreshA11y")} disabled={refresh.refreshing} onPress={refresh.start} />
            <Btn kind="secondary" icon="Copy" label={compact ? t("settings.about.copyShort") : t("settings.about.copy")} a11y={t("settings.about.copy")} disabled={!q.data} onPress={copy} />
          </View>
          {groups}
          <Workflows />
          <RepositoryValues repo={repo} />
          <TabOpens opens={opens} />
        </View>
      </ScrollView>
    </View>
  );
}

// How long each recent tab open took to its first drawn content: total, render, the round trip of each read and the first push of
// each subscription it waited for. Kept in memory for this session, so it is empty until a tab has opened.
function TabOpens({ opens }: { opens: TabOpenRecord[] }) {
  const { c } = useUi();
  const t = useT();
  return (
    <SettingGroup title={t("about.tabOpens.title")}>
      {opens.length ? opens.map((o) => (
        <SettingRow key={o.id} label={`${o.tab} · ${o.repo}`} wrapLabel>
          <Text selectable style={{ fontFamily: MONO, fontVariant: TABULAR, fontSize: type.meta.fontSize, color: c.foreground }}>{describeTabOpen(o)}</Text>
        </SettingRow>
      )) : <SettingRow label={t("about.tabOpens.row")}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("about.tabOpens.none")}</Text></SettingRow>}
    </SettingGroup>
  );
}

const REPAIR_LABEL: Record<AboutRepair, { labelKey: MessageKey; a11yKey: MessageKey }> = {
  github: { labelKey: "settings.about.fixGithub", a11yKey: "settings.about.fixGithubA11y" },
  live: { labelKey: "settings.about.openLive", a11yKey: "settings.about.openLive" },
  stats: { labelKey: "settings.about.setStats", a11yKey: "settings.about.setStatsA11y" },
  web: { labelKey: "settings.about.fixWeb", a11yKey: "settings.about.fixWebA11y" },
};

// One group of the diagnostics. A group that failed to read shows its own error with Retry; the others still show.
function Group({ title, what, g, onRepair, onRetry }: { title: string; what: string; g: AboutGroup; onRepair(to: AboutRepair): void; onRetry(): void }) {
  if (!g.ok) return <LoadError what={what} error={g.error} onRetry={onRetry} />;
  return (
    <SettingGroup title={title}>
      {g.rows.map((r) => <AboutLine key={r.label} r={r} onRepair={onRepair} />)}
    </SettingGroup>
  );
}

function AboutLine({ r, onRepair }: { r: AboutRow; onRepair(to: AboutRepair): void }) {
  const { c } = useUi();
  const t = useT();
  const fix = r.repair ? REPAIR_LABEL[r.repair] : null;
  return (
    <SettingRow label={r.label} wrapLabel error={r.problem} badge={r.source ? <OriginBadge source={r.source} /> : null}
      trailing={fix && r.repair ? <Btn kind="secondary" label={t(fix.labelKey)} a11y={t(fix.a11yKey)} onPress={() => onRepair(r.repair!)} /> : null}>
      <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{r.value}</Text>
    </SettingRow>
  );
}

const ORIGIN: Record<AboutSource, MessageKey> = { default: "settings.about.originDefault", detected: "settings.about.originDetected", user: "settings.about.originUser" };
// Where a value comes from: the same pill as the source badge of the APM settings.
function OriginBadge({ source }: { source: AboutSource }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View accessibilityLabel={t("common.source", { origin: t(ORIGIN[source]) })} style={{ alignSelf: "center", height: 20, paddingHorizontal: space[2], borderRadius: radius.pill, justifyContent: "center", backgroundColor: c.surface2 }}>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: source === "user" ? c.foreground : c.foregroundMuted }}>{t(ORIGIN[source])}</Text>
    </View>
  );
}

// The values the selected repository sets in its shared config, read-only, each with where it comes from. They change by PR.
function RepositoryValues({ repo }: { repo: string }) {
  const { c } = useUi();
  const t = useT();
  const get = useRpc(configGet);
  const q = useQuery({ queryKey: ["apm", "config", repo], queryFn: () => get({ repo }) });
  const rows = useMemo(() => (q.data ? configRows(q.data).get(REPOSITORY_GROUP) ?? [] : []), [q.data]);
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what={t("settings.about.repoValuesWhat", { repo })} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <SettingGroup title={t("settings.about.repoValuesTitle", { repo })}>
      {rows.length ? rows.map((r) => (
        <SettingRow key={r.key} label={r.key} mono wrapLabel badge={<SourceBadge source={r.source} />}>
          <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{showValue(r.value)}</Text>
        </SettingRow>
      )) : <SettingRow label={t("settings.about.values")}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("common.none")}</Text></SettingRow>}
    </SettingGroup>
  );
}

// Read-only: the workflow values in effect per repository, and where they come from.
function Workflows() {
  const { c } = useUi();
  const t = useT();
  const fetch = useRpc(repoWorkflows);
  const fetchFormats = useRpc(repoFormats);
  const q = useQuery({ queryKey: WORKFLOWS_KEY, queryFn: () => fetch({ fresh: takeFresh("workflows") }) });
  const formats = useQuery({ queryKey: FORMATS_KEY, queryFn: () => fetchFormats({ fresh: takeFresh("formats") }) });
  const value = (text: string) => <Text selectable style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foreground, fontFamily: MONO }}>{text}</Text>;
  const note = (text: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{text}</Text>;
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what={t("settings.about.workflowsWhat")} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      {q.data.workflows.map((w) => {
        const f = formats.data?.formats.find((x) => x.repo === w.repo);
        let source: string | undefined;
        if (f) source = f.source === "repository" ? ".github/ISSUE_TEMPLATE" : t("settings.about.kitForms");
        let formatsValue = t("common.unknownCap");
        if (f) formatsValue = f.names.join(", ") || t("common.none");
        else if (formats.isLoading) formatsValue = "…";
        return (
          <SettingGroup key={w.repo} title={q.data.workflows.length > 1 ? t("settings.about.workflowRepo", { repo: w.repo }) : t("settings.about.workflow")}>
            <SettingRow label={t("settings.about.file")} error={w.error} note={w.warning ? note(w.warning) : null} trailing={w.file ? <Btn kind="secondary" label={t("common.open")} a11y={t("settings.about.openFile", { file: w.file, repo: w.repo })} onPress={() => open(w.url)} /> : null}>
              {value(w.file ?? t("settings.about.notConfigured"))}
            </SettingRow>
            <SettingRow label={t("settings.about.states")}>{value(w.workflow.stateLabels.join(", "))}</SettingRow>
            <SettingRow label={t("settings.about.unblockTo")}>{value(unblockTarget(w.workflow) ?? t("common.none"))}</SettingRow>
            <SettingRow label={t("settings.about.approveOwn")}>{value(w.workflow.selfApprove || t("common.off"))}</SettingRow>
            <SettingRow label={t("settings.about.verdictPattern")}>{value(w.workflow.verdictPattern)}</SettingRow>
            <SettingRow label={t("settings.about.issueFormats")} error={f?.error} note={source ? note(t("settings.about.from", { source })) : null}>
              {value(formatsValue)}
            </SettingRow>
            <SettingRow label={t("settings.about.landIn")} note={w.workflow.intake.state === "Backlog" ? note(t("settings.about.landInNote")) : null}>
              {value(w.workflow.intake.state)}
            </SettingRow>
            <SettingRow label={t("settings.about.submitLanguage")}>{value(w.workflow.submit.language)}</SettingRow>
          </SettingGroup>
        );
      })}
    </>
  );
}
