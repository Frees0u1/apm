import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { configGet, notifyLog, profileSave, type NotifyLogEntry } from "../shared/contracts";
import { age } from "./format";
import { Banner, Btn, InlineError, msg, Press, Segmented, SettingGroup, SettingRow, Skeleton, useUi } from "./kit";
import { CHANNELS, channelChange, channelOf, hasModeRule, historyPane, NOTIFY_ROWS, shownChannel, type NotifyChannel } from "./notifications";
import { optical, radius, space, type } from "./tokens";

const CONFIG_KEY = (repo: string) => ["apm", "config", repo];
const LOG_KEY = (repo: string) => ["apm", "notify-log", repo];

// The notifications page of one repository (docs/board.md): the channel of each catalog event, then the notification log, newest first.
// The log is read when the page opens and on Retry. A channel control writes that one event's channel to the active profile.
export function NotificationsView({ repo, onBack, onShowIssue }: { repo: string; onBack(): void; onShowIssue(repo: string, number: number): void }) {
  const { c, compact } = useUi();
  const readConfig = useRpc(configGet);
  const readLog = useRpc(notifyLog);
  const config = useQuery({ queryKey: CONFIG_KEY(repo), queryFn: () => readConfig({ repo }) });
  const log = useQuery({ queryKey: LOG_KEY(repo), queryFn: () => readLog({ repo }), gcTime: 0 });
  const pane = historyPane({ isLoading: log.isLoading, error: log.error, entries: log.data?.entries.length });
  const pad = compact ? space[3] : space[6];
  const view = config.data;
  const qc = useQueryClient();
  const save = useRpc(profileSave);
  const [pending, setPending] = useState<Record<string, NotifyChannel | undefined>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [retry, setRetry] = useState<Record<string, NotifyChannel | undefined>>({});
  // One event's channel to the active profile. A refusal clears the pending value (the row shows the read channel again) and keeps the value for Retry.
  const write = async (id: string, channel: NotifyChannel) => {
    if (!view?.profile || pending[id]) return;
    setPending((p) => ({ ...p, [id]: channel }));
    setErrors((e) => ({ ...e, [id]: undefined }));
    try {
      await save({ repo, name: view.profile, changes: channelChange(id, channel) });
      await qc.invalidateQueries({ queryKey: CONFIG_KEY(repo) });
    } catch (e) {
      setErrors((x) => ({ ...x, [id]: msg(e) }));
      setRetry((r) => ({ ...r, [id]: channel }));
    } finally {
      setPending((p) => ({ ...p, [id]: undefined }));
    }
  };
  const muted = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label="Back" a11y="Back from Notifications" onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>Notifications</Text>
          </View>
          <SettingGroup title="Events">
            {config.error && !view ? <View style={{ padding: space[3] }}><Banner text={`Couldn't read the run settings of ${repo}: ${msg(config.error)}`} onRetry={() => void config.refetch()} /></View>
              : !view ? <View style={{ padding: space[3] }}><Skeleton h={52} /></View>
              : [
                !view.profile ? <View key="no-profile" style={{ padding: space[3] }}><Text style={muted}>No active profile: pick one in Settings to change a channel.</Text></View> : null,
                ...NOTIFY_ROWS.map((row) => {
                const err = errors[row.id];
                const note = (
                  <>
                    {hasModeRule(view.config, row.id) ? <Text style={muted}>A mode rule can win over this</Text> : null}
                    {err ? <InlineError text={`Couldn't save ${row.id}: ${err}`} onRetry={() => void write(row.id, retry[row.id]!)} retryLabel={`Retry ${row.id}`} /> : null}
                  </>
                );
                return (
                  <SettingRow key={row.id} label={row.id} inline mono wrapLabel note={note}>
                    <View style={{ width: compact ? 168 : 216, opacity: pending[row.id] ? 0.6 : 1 }} pointerEvents={view.profile && !pending[row.id] ? "auto" : "none"}>
                      <Segmented options={CHANNELS} a11y={`Channel of ${row.id}`}
                        value={shownChannel(channelOf(view.config, row.id), pending[row.id])} onChange={(ch) => void write(row.id, ch)} />
                    </View>
                  </SettingRow>
                );
              })]}
          </SettingGroup>
          <SettingGroup title="History">
            {pane === "loading" ? <View style={{ padding: space[3] }}><Skeleton h={52} /></View>
              : pane === "error" ? <View style={{ padding: space[3] }}><Banner text={`Couldn't read the notification log: ${msg(log.error)}`} onRetry={() => void log.refetch()} /></View>
              : pane === "empty" || !log.data ? <View style={{ padding: space[4] }}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No notifications yet.</Text></View>
              : log.data.entries.map((e, i) => <LogRow key={`${e.at}:${e.event}:${i}`} entry={e} repo={repo} onShowIssue={onShowIssue} />)}
          </SettingGroup>
        </View>
      </ScrollView>
    </View>
  );
}

function LogRow({ entry: e, repo, onShowIssue }: { entry: NotifyLogEntry; repo: string; onShowIssue(repo: string, number: number): void }) {
  const { c } = useUi();
  const ref = e.ref;
  const body = (
    <View style={{ gap: optical,paddingHorizontal: space[4], paddingVertical: space[3] }}>
      <View style={{ flexDirection: "row", gap: space[2], alignItems: "baseline" }}>
        <Text style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "500", color: c.foreground }}>{e.title}</Text>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{age(new Date(e.at).toISOString())} ago</Text>
      </View>
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{e.event}{e.channel === "push" ? "" : ` · ${e.channel}`}</Text>
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{e.message}</Text>
    </View>
  );
  if (!ref) return body;
  const label = `Show ${ref.kind === "pr" ? "PR " : ""}#${ref.number} on the board`;
  return <Press accessibilityRole="link" accessibilityLabel={label} onPress={() => onShowIssue(e.repo ?? repo, ref.number)} style={{ borderRadius: radius.panel }}>{body}</Press>;
}
