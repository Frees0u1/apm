import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { configGet, notifyLog, profileSave, type NotifyLogEntry } from "../shared/contracts";
import { age } from "./format";
import { useT } from "./i18n";
import { Banner, Btn, InlineError, msg, Press, Segmented, SettingGroup, SettingRow, Skeleton, useUi } from "./kit";
import { CHANNELS, channelOf, eventLabel, isMachineEvent, formatModeRules, historyPane, modeRulesOf, NOTIFY_ROWS, rowStep, shownChannel, writeRequest, type NotifyChannel, type RowEvent, type RowState } from "./notifications";
import { contentWidth, optical, radius, space, type } from "./tokens";

const CONFIG_KEY = (repo: string) => ["apm", "config", repo];
const LOG_KEY = (repo: string) => ["apm", "notify-log", repo];

// The notifications page of one repository (docs/board.md): the channel of each catalog event, then the notification log, newest first.
// The log is read when the page opens and on Retry. A channel control writes that one event's channel to the active profile.
export function NotificationsView({ repo, onBack, onShowIssue, onShowMachine }: { repo: string; onBack(): void; onShowIssue(repo: string, number: number): void; onShowMachine(): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const channelOptions = CHANNELS.map((o) => ({ value: o.value, label: t(o.labelKey) }));
  const readConfig = useRpc(configGet);
  const readLog = useRpc(notifyLog);
  const config = useQuery({ queryKey: CONFIG_KEY(repo), queryFn: () => readConfig({ repo }) });
  const log = useQuery({ queryKey: LOG_KEY(repo), queryFn: () => readLog({ repo }), gcTime: 0 });
  const pane = historyPane({ isLoading: log.isLoading, error: log.error, entries: log.data?.entries.length });
  const pad = compact ? space[3] : space[6];
  const view = config.data;
  const qc = useQueryClient();
  const save = useRpc(profileSave);
  const [rows, setRows] = useState<Record<string, RowState | undefined>>({});
  const step = (id: string, e: RowEvent) => setRows((r) => ({ ...r, [id]: rowStep(r[id] ?? {}, e) }));
  // Read the settings again after a write. A failed read keeps the saved channel on the row, with a note and a Retry that reads again.
  const reread = async (id: string) => {
    try {
      await qc.refetchQueries({ queryKey: CONFIG_KEY(repo) }, { throwOnError: true });
      step(id, { type: "done" });
    } catch {
      step(id, { type: "unread" });
    }
  };
  // One event's channel to the active profile. A refusal shows the read channel again and keeps the value for Retry.
  const write = async (id: string, channel: NotifyChannel) => {
    const changes = view?.profile ? writeRequest(view.profile, id, channelOf(view.config, id), rows[id], channel) : null;
    if (!view?.profile || !changes) return;
    step(id, { type: "start", channel });
    try {
      await save({ repo, name: view.profile, changes });
    } catch (e) {
      step(id, { type: "refused", error: msg(e) });
      return;
    }
    await reread(id);
  };
  const muted = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={t("common.back")} a11y={t("settings.notifications.backA11y")} onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("settings.notifications.title")}</Text>
          </View>
          <SettingGroup title={t("settings.notifications.events")}>
            {config.error && !view ? <View style={{ padding: space[3] }}><Banner text={t("settings.notifications.readFailed", { repo, error: msg(config.error) })} onRetry={() => void config.refetch()} /></View>
              : !view ? <View style={{ padding: space[3] }}><Skeleton h={52} /></View>
              : [
                !view.profile ? <View key="no-profile" style={{ padding: space[3] }}><Text style={muted}>{t("settings.notifications.noProfile")}</Text></View> : null,
                ...NOTIFY_ROWS.map((row) => {
                const s = rows[row.id];
                const label = eventLabel(row.id, t);
                const rules = modeRulesOf(view.config, row.id);
                const note = (
                  <>
                    {rules.length ? <Text style={muted}>{t("settings.notifications.modeRule", { rules: formatModeRules(rules, t) })}</Text> : null}
                    {s?.error && s.retry ? <InlineError text={t("settings.notifications.saveFailed", { id: label, error: s.error })} onRetry={() => void write(row.id, s.retry!)} retryLabel={t("settings.notifications.retry", { id: label })} /> : null}
                    {s?.saved ? <InlineError text={t("settings.notifications.savedUnread", { id: label })} onRetry={() => void reread(row.id)} retryLabel={t("settings.notifications.rereadA11y", { id: label })} /> : null}
                  </>
                );
                return (
                  <SettingRow key={row.id} label={label} inline wrapLabel note={note}>
                    <View style={{ width: compact ? 168 : 216, opacity: s?.pending ? 0.6 : 1 }}>
                      <Segmented options={channelOptions} a11y={t("settings.notifications.channelOf", { id: label })} disabled={!view.profile || !!s?.pending}
                        value={shownChannel(channelOf(view.config, row.id), s)} onChange={(ch) => void write(row.id, ch)} />
                    </View>
                  </SettingRow>
                );
              })]}
          </SettingGroup>
          <SettingGroup title={t("settings.notifications.history")}>
            {pane === "loading" ? <View style={{ padding: space[3] }}><Skeleton h={52} /></View>
              : pane === "error" ? <View style={{ padding: space[3] }}><Banner text={t("settings.notifications.logFailed", { error: msg(log.error) })} onRetry={() => void log.refetch()} /></View>
              : pane === "empty" || !log.data ? <View style={{ padding: space[4] }}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.notifications.empty")}</Text></View>
              : log.data.entries.map((e, i) => <LogRow key={`${e.at}:${e.event}:${i}`} entry={e} repo={repo} onShowIssue={onShowIssue} onShowMachine={onShowMachine} />)}
          </SettingGroup>
        </View>
      </ScrollView>
    </View>
  );
}

function LogRow({ entry: e, repo, onShowIssue, onShowMachine }: { entry: NotifyLogEntry; repo: string; onShowIssue(repo: string, number: number): void; onShowMachine(): void }) {
  const { c } = useUi();
  const t = useT();
  const ref = e.ref;
  const body = (
    <View style={{ gap: optical,paddingHorizontal: space[4], paddingVertical: space[3] }}>
      <View style={{ flexDirection: "row", gap: space[2], alignItems: "baseline" }}>
        <Text style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "500", color: c.foreground }}>{e.title}</Text>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("common.ago", { age: age(new Date(e.at).toISOString()) })}</Text>
      </View>
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{e.event}{e.channel === "push" ? "" : ` · ${e.channel}`}</Text>
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{e.message}</Text>
    </View>
  );
  if (!ref) {
    if (!isMachineEvent(e.event)) return body;
    return <Press accessibilityRole="link" accessibilityLabel={t("settings.notifications.showMachine")} onPress={onShowMachine} style={{ borderRadius: radius.panel }}>{body}</Press>;
  }
  const label = t(ref.kind === "pr" ? "settings.notifications.showPr" : "settings.notifications.showIssue", { number: ref.number });
  return <Press accessibilityRole="link" accessibilityLabel={label} onPress={() => onShowIssue(e.repo ?? repo, ref.number)} style={{ borderRadius: radius.panel }}>{body}</Press>;
}
