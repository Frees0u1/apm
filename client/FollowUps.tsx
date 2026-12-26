// The follow-up list and report (docs/design.md section 12, docs/board.md). It reads the follow-up rows of the For you feed and
// the live runs and queue, and keeps no follow-up record of its own: every action is an RPC that runs `apm-flow follow-up`
// (report, remove, seen) or the profile save (Pause all, Resume all). The report shows beside the list on a wide screen and in
// a sheet on a phone.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { configGet, followUpRemove, followUpReport, followUpSeen, profileSave } from "../shared/contracts";
import { valueAt, type FollowUpRow } from "../shared/panel.ts";
import { answered } from "./answered";
import { RepoEnginesContext } from "./RepoEngines";
import { useT, type Translate } from "./i18n";
import { Btn, Empty, InlineError, msg, open, Press, Sheet, useUi } from "./kit";
import {
  clockText, latestReport, nextShown, reportRunState, reportsNewestFirst, scheduleState, SCHEDULE_LABEL, selectedRow, skipKind, SKIP_LABEL, statusText, unseenCardKey, whenText,
  type FollowUpReport, type NextShown,
} from "./follow-ups";
import { useEnter } from "./motion";
import { Group, Title } from "./panel-kit";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";

const CONFIG_KEY = (repo: string) => ["apm", "config", repo];
// How long a Report now answer keeps showing Queued before the live feeds take over: one engine tick with room.
const BRIDGE_MS = 20_000;

// Opening a report takes its card out of Needs you: the card leaves at once (client/answered.ts) and `follow-up seen` stores the
// read. A refusal brings the card back with the message. `cardKey` is null when the report has no card.
export function useMarkSeen() {
  const seen = useRpc(followUpSeen);
  const toast = useToast();
  return (repo: string, id: string, cardKey: string | null) => {
    const rec = cardKey ? answered.answer(repo, cardKey) : undefined;
    seen({ repo, id }).catch((e) => {
      answered.drop(rec);
      toast.error(msg(e));
    });
  };
}

function nextText(n: NextShown, t: Translate): string | null {
  if (n.kind === "paused") return t("followUp.next.paused");
  if (n.kind === "due") return t("followUp.next.due");
  return n.kind === "at" ? whenText(n.at) : null;
}

function StatusTag({ status }: { status: string | null }) {
  const { c } = useUi();
  const t = useT();
  const tones: Record<string, string> = { "needs-attention": c.statusWarning, done: c.statusSuccess };
  const tone = (status && tones[status]) || c.foregroundMuted;
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: tone }}>{status ? statusText(status, t) : t("followUp.noReports")}</Text>;
}

// What a row says about the run: Running…, Queued, or the skip line with its label.
function activityText(f: FollowUpRow, state: "running" | "queued" | null, t: Translate): string | null {
  if (state === "running") return t("followUp.running");
  if (state === "queued") return t("followUp.queued");
  if (!f.lastSkip) return null;
  const kind = skipKind(f.lastSkip.reason);
  return t("followUp.skip.line", { time: clockText(f.lastSkip.at), label: kind ? t(SKIP_LABEL[kind]) : f.lastSkip.reason.split("; ")[0] });
}

type RowEnv = { repo: string; paused: boolean; now: number; stateOf(f: FollowUpRow): "running" | "queued" | null };

function ItemRow({ f, first, selected, env, onOpen }: { f: FollowUpRow; first: boolean; selected: boolean; env: RowEnv; onOpen(): void }) {
  const { c } = useUi();
  const t = useT();
  const last = latestReport(f);
  const next = nextText(nextShown(f, env.paused, env.now), t);
  const activity = activityText(f, env.stateOf(f), t);
  const muted = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  return (
    <View style={{ paddingHorizontal: space[4], paddingVertical: space[3], gap: space[1], borderTopWidth: first ? 0 : 1, borderColor: c.border, backgroundColor: selected ? c.surface2 : undefined }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        {f.subject !== null ? (
          <Press accessibilityRole="link" accessibilityLabel={t("followUp.openSubject", { n: f.subject })} hitSlop={6} onPress={() => open(`https://github.com/${env.repo}/issues/${f.subject}`)}>
            <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, color: c.accent }}>#{f.subject}</Text>
          </Press>
        ) : null}
        <Press accessibilityRole="button" accessibilityLabel={t("followUp.openReport", { title: f.title })} accessibilityState={{ selected }} onPress={onOpen} style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={2} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{f.title}</Text>
        </Press>
        <StatusTag status={last?.status ?? null} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space[3] }}>
        <Text style={muted}>{t("followUp.last", { time: last ? whenText(last.at) : "—" })}</Text>
        <Text style={muted}>{t("followUp.next", { time: next ?? "—" })}</Text>
        <Text style={muted}>{t("followUp.scheduleLine", { state: t(SCHEDULE_LABEL[scheduleState(f)]) })}</Text>
      </View>
      {activity ? <Text accessibilityLiveRegion="polite" style={{ ...muted, color: f.lastSkip && !env.stateOf(f) ? c.statusWarning : c.foregroundMuted }}>{activity}</Text> : null}
    </View>
  );
}

// The summary, the changes and the action of one report.
function ReportBody({ r }: { r: FollowUpReport }) {
  const { c } = useUi();
  const t = useT();
  const text = { fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground } as const;
  return (
    <View style={{ gap: space[1] }}>
      <Text style={text}>{r.summary}</Text>
      <Text style={text}><Text style={{ fontWeight: "600" }}>{t("followUp.changes")}  </Text>{r.changes.length ? r.changes.join(" ") : t("followUp.none")}</Text>
      <Text style={text}><Text style={{ fontWeight: "600" }}>{t("followUp.action")}  </Text>{r.action ?? t("followUp.none")}</Text>
    </View>
  );
}

// Remove asks first: Yes, remove runs `follow-up remove`, Keep leaves the item as it is. The confirmation fades in place.
function RemoveRow({ title, busy, onRemove }: { title: string; busy: boolean; onRemove(): void }) {
  const t = useT();
  const { reduceMotion } = useUi();
  const [confirming, setConfirming] = useState(false);
  const enter = useEnter(confirming, { distance: 0, reduceMotion });
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], alignItems: "center" }}>
      {enter.mounted ? (
        <Animated.View style={[enter.style, { flexDirection: "row", gap: space[2] }]}>
          <Btn kind="danger" disabled={busy} label={t("followUp.yesRemove")} a11y={t("followUp.yesRemoveA11y", { title })} onPress={onRemove} />
          <Btn kind="quiet" disabled={busy} label={t("followUp.keep")} a11y={t("followUp.keepA11y", { title })} onPress={() => setConfirming(false)} />
        </Animated.View>
      ) : <Btn kind="quiet" disabled={busy} icon="Trash2" label={t("followUp.remove")} a11y={t("followUp.removeA11y", { title })} onPress={() => setConfirming(true)} />}
    </View>
  );
}

// The report of one item: the question, Report now, the latest report (or an earlier one picked from History), the schedule
// line and Remove. The parent keys it by the item, so its picked date and confirmation reset when another item opens.
function ReportPane({ f, env, busy, failure, onReport, onRemove, onClose }: {
  f: FollowUpRow; env: RowEnv; busy: boolean; failure: string | null; onReport(): void; onRemove(): void; onClose?(): void;
}) {
  const { c } = useUi();
  const t = useT();
  const [picked, setPicked] = useState<string | null>(null);
  const reports = reportsNewestFirst(f);
  const shown = reports.find((r) => r.at === picked) ?? reports[0] ?? null;
  const earlier = shown !== null && shown !== reports[0];
  const state = env.stateOf(f);
  const activity = activityText(f, state, t);
  const next = nextText(nextShown(f, env.paused, env.now), t);
  const head = { fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground } as const;
  return (
    <View style={{ gap: space[4], padding: space[4], borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <View style={{ gap: space[1] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text accessibilityRole="header" style={{ ...head, flex: 1 }}>{f.title}</Text>
          {onClose ? <Btn kind="quiet" label={t("followUp.close")} a11y={t("followUp.closeA11y", { title: f.title })} onPress={onClose} /> : null}
        </View>
        {f.subject !== null ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>#{f.subject}</Text> : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], alignItems: "center" }}>
        <Btn kind="primary" disabled={state !== null || busy} label={state ? t(state === "running" ? "followUp.running" : "followUp.queued") : t("followUp.reportNow")}
          a11y={t("followUp.reportNowA11y", { title: f.title })} onPress={onReport} />
        {!state && activity ? <Text accessibilityLiveRegion="polite" style={{ fontSize: type.meta.fontSize, color: c.statusWarning }}>{activity}</Text> : null}
      </View>
      <View style={{ gap: space[1] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text accessibilityRole="header" style={{ ...head, flex: 1 }}>{earlier && shown ? t("followUp.earlierOf", { time: whenText(shown.at) }) : t("followUp.latest")}</Text>
          {shown ? <StatusTag status={shown.status} /> : null}
          {earlier ? <Btn kind="quiet" label={t("followUp.latest")} a11y={t("followUp.latestA11y")} onPress={() => setPicked(null)} /> : null}
        </View>
        {shown ? <ReportBody r={shown} /> : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("followUp.noReports")}</Text>}
      </View>
      {reports.length > 1 ? (
        <View style={{ gap: space[1] }}>
          <Text accessibilityRole="header" style={head}>{t("followUp.history")}</Text>
          {reports.slice(1).map((r) => (
            <Press key={r.at} accessibilityRole="button" accessibilityLabel={t("followUp.historyOpen", { time: whenText(r.at), status: statusText(r.status, t) })} accessibilityState={{ selected: shown === r }}
              onPress={() => setPicked(r.at)} style={{ minHeight: 36, justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.control, backgroundColor: shown === r ? c.surface2 : "transparent" }}>
              <View style={{ flexDirection: "row", gap: space[2] }}>
                <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{whenText(r.at)}</Text>
                <StatusTag status={r.status} />
              </View>
            </Press>
          ))}
        </View>
      ) : null}
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>
        {t("followUp.scheduleLine", { state: t(SCHEDULE_LABEL[scheduleState(f)]) })}{f.schedule ? ` · ${f.schedule.days.join(",")} ${f.schedule.time}` : ""}{next ? ` · ${t("followUp.next", { time: next })}` : ""}
      </Text>
      {failure ? <InlineError text={failure} /> : null}
      <RemoveRow title={f.title} busy={busy} onRemove={onRemove} />
    </View>
  );
}

// The follow-up list of the selected repository: its rows, Pause all or Resume all, and the report of the open row.
export function FollowUps({ repo, rows, selectedId, onSelect, onBack }: { repo: string; rows: readonly FollowUpRow[]; selectedId: string | null; onSelect(id: string | null): void; onBack(): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const now = useNow(1000);
  const engine = useContext(RepoEnginesContext).get(repo.toLowerCase());
  const readConfig = useRpc(configGet);
  const save = useRpc(profileSave);
  const report = useRpc(followUpReport);
  const remove = useRpc(followUpRemove);
  const markSeen = useMarkSeen();
  const config = useQuery({ queryKey: CONFIG_KEY(repo), queryFn: () => readConfig({ repo }) });
  const paused = valueAt(config.data?.config, "followUps.schedule") === false;
  const profile = config.data?.profile ?? null;
  // The engine's own answer to Report now (queued, or refused because a job exists) shows Queued until the live feeds say more.
  const [asked, setAsked] = useState<Record<string, number>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  useEffect(() => {
    const waits = Object.values(asked);
    if (!waits.length) return;
    const timer = setTimeout(() => setAsked((a) => Object.fromEntries(Object.entries(a).filter(([, at]) => Date.now() - at < BRIDGE_MS))), BRIDGE_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  const env: RowEnv = { repo, paused, now, stateOf: (f) => reportRunState(f.id, engine?.runs, engine?.queued, asked[f.id] !== undefined && now - asked[f.id] < BRIDGE_MS) };
  const current = selectedRow(rows, selectedId);
  // The phone sheet opens only for the item that was picked: it closes when that item leaves the list.
  const sheetRow = compact ? rows.find((r) => r.id === selectedId) ?? null : null;
  const select = (id: string | null) => {
    setFailure(null);
    onSelect(id);
  };
  const openRow = (f: FollowUpRow) => {
    select(f.id);
    markSeen(repo, f.id, unseenCardKey(f));
  };
  const reportNow = async (f: FollowUpRow) => {
    setFailure(null);
    setWriting(f.id);
    try {
      const r = await report({ repo, id: f.id });
      setAsked((a) => ({ ...a, [f.id]: Date.now() }));
      toast.show(t(r.queued ? "followUp.reportQueued" : "followUp.reportBusy", { title: f.title }), { variant: "success" });
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setWriting(null);
    }
  };
  const removeRow = async (f: FollowUpRow) => {
    setFailure(null);
    setWriting(f.id);
    try {
      await remove({ repo, id: f.id });
      toast.show(t("followUp.removed", { title: f.title }), { variant: "success" });
      select(null);
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setWriting(null);
    }
  };
  const setSchedule = async (on: boolean) => {
    if (!profile) return;
    setFailure(null);
    setWriting("schedule");
    try {
      await save({ repo, name: profile, changes: { "followUps.schedule": on } });
      await qc.refetchQueries({ queryKey: CONFIG_KEY(repo) });
      toast.show(t(on ? "followUp.resumedDone" : "followUp.pausedDone"), { variant: "success" });
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setWriting(null);
    }
  };
  // `inSheet`: the failure shows inside the sheet, because the page behind a modal sheet is not seen.
  const pane = (row: FollowUpRow | null, inSheet: boolean): ReactNode => row ? (
    <ReportPane key={row.id} f={row} env={env} busy={writing === row.id} failure={inSheet ? failure : null}
      onReport={() => void reportNow(row)} onRemove={() => void removeRow(row)} onClose={inSheet ? () => select(null) : undefined} />
  ) : null;
  const list = (
    <View style={{ gap: space[2], flex: 1, minWidth: 0 }}>
      {rows.length ? (
        <>
          <Group>{rows.map((f, i) => <ItemRow key={f.id} f={f} first={i === 0} selected={!compact && current?.id === f.id} env={env} onOpen={() => openRow(f)} />)}</Group>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[2] }}>
            <Text style={{ flex: 1, fontSize: type.meta.fontSize, color: paused ? c.statusWarning : c.foregroundMuted }}>{paused ? t("followUp.allPaused") : t("followUp.localTime")}</Text>
            {paused
              ? <Btn kind="quiet" disabled={!profile || writing === "schedule"} label={t("followUp.resumeAll")} a11y={t("followUp.resumeAllA11y")} onPress={() => void setSchedule(true)} />
              : <Btn kind="quiet" disabled={!profile || writing === "schedule"} label={t("followUp.pauseAll")} a11y={t("followUp.pauseAllA11y")} onPress={() => void setSchedule(false)} />}
          </View>
          {!profile && config.data ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, paddingHorizontal: space[2] }}>{t("followUp.noProfile")}</Text> : null}
        </>
      ) : <Empty title={t("followUp.empty")} icon="ClipboardList" />}
    </View>
  );
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("followUp.title")} count={rows.length} beside={null}
        right={<Btn kind="quiet" icon="ChevronLeft" label={t("followUp.back")} a11y={t("followUp.backA11y")} onPress={onBack} />} />
      {failure && !sheetRow ? <InlineError text={failure} /> : null}
      {compact ? (
        <>
          {list}
          {sheetRow ? <Sheet title={sheetRow.title} open onOpenChange={(o) => { if (!o) select(null); }} contentContainerStyle={{ gap: space[4] }}><>{pane(sheetRow, true)}</></Sheet> : null}
        </>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[4] }}>
          {list}
          <View style={{ flex: 1, minWidth: 0 }}>{pane(current, false)}</View>
        </View>
      )}
    </View>
  );
}

// The follow-up entry beside the Needs you title: its name and how many items the repository has.
export function FollowUpEntry({ count, onOpen }: { count: number; onOpen(): void }) {
  const { c } = useUi();
  const t = useT();
  return (
    <Press accessibilityRole="button" accessibilityLabel={t("followUp.entryA11y", { count })} onPress={onOpen}
      style={{ flexDirection: "row", alignItems: "center", gap: optical + space[1], minHeight: 32, paddingHorizontal: space[2], borderRadius: radius.control }}>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("followUp.entry")}  {count}</Text>
      <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
    </Press>
  );
}
