// The follow-up list and report (docs/design.md section 12, docs/board.md). It reads the follow-up rows of the For you feed and
// the live runs and queue, and keeps no follow-up record of its own: every action is an RPC that runs `apm-flow follow-up`
// (report, remove, seen) or the profile save (Pause all, Resume all). The report shows beside the list on a wide screen and in
// a sheet on a phone.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Animated, Text, View, type TextStyle } from "react-native";
import { configGet, followUpRemove, followUpReport, followUpSchedule, followUpSeen, profileSave } from "../shared/contracts";
import { valueAt, type FollowUpRef, type FollowUpRow } from "../shared/panel.ts";
import { answered } from "./answered";
import { RepoEnginesContext } from "./RepoEngines";
import { getLanguage, useT, type Translate } from "./i18n";
import { useBoardTimeZone } from "./language";
import { FeedRetry } from "./FeedGate";
import { Btn, Empty, InlineError, MONO, msg, open, Press, Sheet, Skeleton, Switch, touchBox, useUi } from "./kit";
import { useFollowUpHistory } from "./useFollowUpHistory";
import {
  clockText, formatScheduleDays, isV2Report, latestReport, linkRefs, nextShown, REF_LABEL, refUrl, reportRunState, reportsNewestFirst, scheduleState, SCHEDULE_LABEL, selectedRow, skipKind, SKIP_LABEL, splitTables, statusText, unseenCardKey, whenText,
  type FollowUpReport, type NextShown,
} from "./follow-ups";
import { EditFollowUpSheet, EditScheduleSheet } from "./FollowUpForms";
import { useEnter } from "./motion";
import { Group, Title } from "./panel-kit";
import { radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";

const CONFIG_KEY = (repo: string) => ["apm", "config", repo];
// How long a Report now answer keeps showing Queued before the live feeds take over: one engine tick with room.
const BRIDGE_MS = 20_000;

// Opening a report takes its card out of Needs you: the card leaves at once (client/answered.ts) and `follow-up seen` stores the
// read, up to the time of the report on screen (`at`: the engine never marks a newer report as read). A refusal brings the card
// back with the message. `cardKey` is null when the report has no card. Kept data stores no read: the report opens, and the card
// stays until it is opened on live data. `stillLocked` asks again at the press.
export function useMarkSeen() {
  const seen = useRpc(followUpSeen);
  const toast = useToast();
  return (repo: string, id: string, cardKey: string | null, at: string | null, stillLocked: () => boolean) => {
    if (at === null || stillLocked()) return;
    const rec = cardKey ? answered.answer(repo, cardKey) : undefined;
    seen({ repo, id, at }).catch((e) => {
      answered.drop(rec);
      toast.error(msg(e));
    });
  };
}

function nextText(n: NextShown, t: Translate, timeZone?: string, locale?: string): string | null {
  if (n.kind === "paused") return t("followUp.next.paused");
  if (n.kind === "due") return t("followUp.next.due");
  return n.kind === "at" ? whenText(n.at, timeZone, locale) : null;
}

function StatusTag({ status }: { status: string | null }) {
  const { c } = useUi();
  const t = useT();
  const tones: Record<string, string> = { "needs-attention": c.statusWarning, done: c.statusSuccess };
  const tone = (status && tones[status]) || c.foregroundMuted;
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: tone }}>{status ? statusText(status, t) : t("followUp.noReports")}</Text>;
}

// What a row says about the run: Running…, Queued, or the skip line with its label.
function activityText(f: FollowUpRow, state: "running" | "queued" | null, t: Translate, timeZone?: string, locale?: string): string | null {
  if (state === "running") return t("followUp.running");
  if (state === "queued") return t("followUp.queued");
  if (!f.lastSkip) return null;
  const kind = skipKind(f.lastSkip.reason);
  return t("followUp.skip.line", { time: clockText(f.lastSkip.at, timeZone, locale), label: kind ? t(SKIP_LABEL[kind]) : f.lastSkip.reason.split("; ")[0] });
}

type RowEnv = { repo: string; paused: boolean; now: number; stateOf(f: FollowUpRow): "running" | "queued" | null };

// The id of an item (for example fu-7): a short muted mono label, so a maintainer can name it in the CLI.
function IdLabel({ id }: { id: string }) {
  const { c } = useUi();
  const t = useT();
  return <Text accessibilityLabel={t("followUp.idA11y", { id })} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted, fontFamily: MONO }}>{id}</Text>;
}

function ItemRow({ f, first, selected, env, onOpen }: { f: FollowUpRow; first: boolean; selected: boolean; env: RowEnv; onOpen(): void }) {
  const { c, touch } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const last = latestReport(f);
  const next = nextText(nextShown(f, env.paused, env.now), t, timeZone, getLanguage());
  const activity = activityText(f, env.stateOf(f), t, timeZone, getLanguage());
  const muted = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  return (
    <View style={{ paddingHorizontal: space[4], paddingVertical: space[3], gap: space[1], borderTopWidth: first ? 0 : 1, borderColor: c.border, backgroundColor: selected ? c.surface2 : undefined }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        {f.subject !== null ? (
          <Press accessibilityRole="link" accessibilityLabel={t("followUp.openSubject", { n: f.subject })} hitSlop={touch ? undefined : 6} style={touch ? { ...touchBox, alignItems: "center", justifyContent: "center" } : undefined} onPress={() => open(`https://github.com/${env.repo}/issues/${f.subject}`)}>
            <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, color: c.accent }}>#{f.subject}</Text>
          </Press>
        ) : null}
        <Press accessibilityRole="button" accessibilityLabel={t("followUp.openReport", { title: f.title })} accessibilityState={{ selected }} onPress={onOpen} style={{ flex: 1, minWidth: 0, ...(touch ? touchBox : null), justifyContent: "center" }}>
          <Text numberOfLines={2} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{f.title}</Text>
        </Press>
        <IdLabel id={f.id} />
        <StatusTag status={last?.status ?? null} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space[3] }}>
        <Text style={muted}>{t("followUp.last", { time: last ? whenText(last.at, timeZone, getLanguage()) : "—" })}</Text>
        <Text style={muted}>{t("followUp.next", { time: next ?? "—" })}</Text>
        <Text style={muted}>{t("followUp.scheduleLine", { state: t(SCHEDULE_LABEL[scheduleState(f)]) })}</Text>
      </View>
      {activity ? <Text accessibilityLiveRegion="polite" style={{ ...muted, color: f.lastSkip && !env.stateOf(f) ? c.statusWarning : c.foregroundMuted }}>{activity}</Text> : null}
    </View>
  );
}

// The number of an issue or a PR, a link to its GitHub page in the selected repository.
function RefLink({ repo, target }: { repo: string; target: FollowUpRef }) {
  const { c, touch } = useUi();
  const t = useT();
  return (
    <Press accessibilityRole="link" accessibilityLabel={t(REF_LABEL[target.kind], { n: target.number })} hitSlop={touch ? undefined : 6} style={touch ? { ...touchBox, alignItems: "center", justifyContent: "center" } : undefined} onPress={() => open(refUrl(repo, target))}>
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.accent }}>#{target.number}</Text>
    </Press>
  );
}

function ReportGroup({ title, children }: { title: string; children: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ gap: space[1] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
      {children}
    </View>
  );
}

// One report. A v2 report shows its headline, then Needs you, changes, items, metrics and the action, each in its own group and
// with no group when it is empty. Text wraps: no line needs a horizontal scroll. A v1 entry shows its summary, changes and action.
function ReportBody({ r, repo, loading }: { r: FollowUpReport; repo: string; loading: boolean }) {
  const { c } = useUi();
  const t = useT();
  const text = { fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground } as const;
  const muted = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  const wrap = { flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: space[2] } as const;
  if (!isV2Report(r)) {
    return (
      <View style={{ gap: space[1] }}>
        <Text style={text}>{r.summary}</Text>
        <Text style={text}><Text style={{ fontWeight: "600" }}>{t("followUp.changes")}  </Text>{r.changes.length ? r.changes.join(" ") : t("followUp.none")}</Text>
        <Text style={text}><Text style={{ fontWeight: "600" }}>{t("followUp.action")}  </Text>{r.action ?? t("followUp.none")}</Text>
      </View>
    );
  }
  return (
    <View style={{ gap: space[3] }}>
      <Text style={{ ...text, fontWeight: "600" }}>{r.summary}</Text>
      {r.needsYou.length ? (
        <ReportGroup title={t("followUp.needsYou")}>
          {r.needsYou.map((n, i) => (
            <View key={i} style={{ gap: space[1] }}>
              <View style={wrap}>
                {n.ref ? <RefLink repo={repo} target={n.ref} /> : null}
                <Text style={{ ...text, flexShrink: 1 }}>{n.reason}</Text>
              </View>
              <Text style={{ ...muted, flexShrink: 1 }}>{n.action}</Text>
            </View>
          ))}
        </ReportGroup>
      ) : null}
      {r.changes.length ? <ReportGroup title={t("followUp.changes")}>{r.changes.map((x, i) => <Text key={i} style={text}>{x}</Text>)}</ReportGroup> : null}
      {r.items.length ? (
        <ReportGroup title={t("followUp.items")}>
          {r.items.map((it, i) => (
            <View key={i} style={{ gap: space[1] }}>
              <View style={wrap}>
                <RefLink repo={repo} target={it.ref} />
                <Text style={{ ...text, flexShrink: 1 }}>{it.title}</Text>
                <Text style={muted}>{it.stage}</Text>
              </View>
              {it.blocker ? <Text style={{ ...muted, color: c.statusWarning }}>{t("followUp.blocker")}  {it.blocker}</Text> : null}
              {it.next ? <Text style={muted}>{t("followUp.nextStep")}  {it.next}</Text> : null}
            </View>
          ))}
        </ReportGroup>
      ) : null}
      {r.metrics.length ? (
        <ReportGroup title={t("followUp.metrics")}>
          {r.metrics.map((m, i) => (
            <View key={i} style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: space[3] }}>
              <Text style={{ ...muted, flexShrink: 1 }}>{m.label}</Text>
              <Text style={{ ...text, fontWeight: "600", flexShrink: 1 }}>{m.value}</Text>
            </View>
          ))}
        </ReportGroup>
      ) : null}
      {r.action ? <ReportGroup title={t("followUp.action")}><Text style={text}>{r.action}</Text></ReportGroup> : null}
      {r.details || r.hasDetails ? <DetailsGroup details={r.details} loading={loading} repo={repo} /> : null}
    </View>
  );
}

// The long part of a v4 report (design 12.2): closed by default; the parent keys it by the report, so each report starts closed.
// The compact feed has no text (`hasDetails`): the group shows a Skeleton until the history brings it. A table sits in its own
// horizontal box, so a wide table never widens the page.
function DetailsGroup({ details, loading, repo }: { details: string | null; loading: boolean; repo: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const parts = useMemo(() => (details ? splitTables(linkRefs(details, repo)) : []), [details, repo]);
  return (
    <View style={{ gap: space[1], minWidth: 0 }}>
      <View style={{ flexDirection: "row" }}>
        <Btn kind="quiet" iconRight={open ? "ChevronDown" : "ChevronRight"} expanded={open} label={t("followUp.details")} a11y={t(open ? "followUp.hideDetailsA11y" : "followUp.showDetailsA11y")} onPress={() => setOpen((v) => !v)} />
      </View>
      {open && details === null && loading ? <Skeleton h={96} r={radius.panel} /> : null}
      {open ? parts.map((p, i) => (p.table
        ? <ScrollView key={i} horizontal showsHorizontalScrollIndicator><Markdown>{p.text}</Markdown></ScrollView>
        : <View key={i} style={{ minWidth: 0 }}><Markdown>{p.text}</Markdown></View>)) : null}
    </View>
  );
}

// Remove asks first: Yes, remove runs `follow-up remove`, Keep leaves the item as it is. The confirmation fades in place.
function RemoveRow({ title, busy, locked, onRemove }: { title: string; busy: boolean; locked: boolean; onRemove(): void }) {
  const t = useT();
  const { reduceMotion } = useUi();
  const [confirming, setConfirming] = useState(false);
  const enter = useEnter(confirming, { distance: 0, reduceMotion });
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], alignItems: "center" }}>
      {enter.mounted ? (
        <Animated.View style={[enter.style, { flexDirection: "row", gap: space[2] }]}>
          <Btn kind="danger" disabled={busy || locked} label={t("followUp.yesRemove")} a11y={t("followUp.yesRemoveA11y", { title })} onPress={onRemove} />
          <Btn kind="quiet" disabled={busy} label={t("followUp.keep")} a11y={t("followUp.keepA11y", { title })} onPress={() => setConfirming(false)} />
        </Animated.View>
      ) : <Btn kind="quiet" disabled={busy || locked} icon="Trash2" label={t("followUp.remove")} a11y={t("followUp.removeA11y", { title })} onPress={() => setConfirming(true)} />}
    </View>
  );
}

function scheduleHeading(f: FollowUpRow, t: Translate): string {
  return f.schedule
    ? t("followUp.scheduleSummary", { days: formatScheduleDays(f.schedule.days, t), time: f.schedule.time })
    : t("followUp.scheduleLine", { state: t(SCHEDULE_LABEL[scheduleState(f)]) });
}

function reportActionLabel(state: "running" | "queued" | null, noReport: boolean, t: Translate): string {
  if (state === "running") return t("followUp.running");
  if (state === "queued") return t("followUp.queued");
  return t(noReport ? "followUp.tryNow" : "followUp.reportNow");
}

// Report now, or Try now for an item with no report yet (the engine then also applies the quota rules of a scheduled run).
function ReportButton({ f, state, disabled, onPress }: { f: FollowUpRow; state: "running" | "queued" | null; disabled: boolean; onPress(): void }) {
  const t = useT();
  return f.reports.length === 0
    ? <Btn kind="primary" disabled={disabled} label={reportActionLabel(state, true, t)} a11y={t("followUp.tryNowA11y", { title: f.title })} onPress={onPress} />
    : <Btn kind="primary" disabled={disabled} label={reportActionLabel(state, false, t)} a11y={t("followUp.reportNowA11y", { title: f.title })} onPress={onPress} />;
}

// The earlier reports. A compact feed has only the latest, so the list shows a loading row, or the error with Retry, while the history loads.
function HistoryList({ reports, shown, history, onPick, head }: {
  reports: FollowUpReport[]; shown: FollowUpReport | null; history: { loading: boolean; error: string | null; retry(): void }; onPick(at: string): void; head: TextStyle;
}) {
  const { c, touch } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  if (reports.length <= 1 && !history.loading && !history.error) return null;
  return (
    <View style={{ gap: space[1] }}>
      <Text accessibilityRole="header" style={head}>{t("followUp.history")}</Text>
      {history.error ? <FeedRetry text={t("common.loadFailed", { what: t("followUp.history"), error: history.error })} what={t("followUp.history")} onRetry={history.retry} /> : null}
      {history.loading && reports.length <= 1 ? <Skeleton h={touch ? touchBox.minHeight : 36} r={radius.control} /> : null}
      {reports.slice(1).map((r) => (
        <Press key={r.at} accessibilityRole="button" accessibilityLabel={t("followUp.historyOpen", { time: whenText(r.at, timeZone, getLanguage()), status: statusText(r.status, t) })} accessibilityState={{ selected: shown === r }}
          onPress={() => onPick(r.at)} style={{ ...(touch ? touchBox : { minHeight: 36 }), justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.control, backgroundColor: shown === r ? c.surface2 : "transparent" }}>
          <View style={{ flexDirection: "row", gap: space[2] }}>
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{whenText(r.at, timeZone, getLanguage())}</Text>
            <StatusTag status={r.status} />
          </View>
        </Press>
      ))}
    </View>
  );
}

// The schedule line of one item: its summary, the on/off switch, Edit schedule and the next time. `off` turns the writes off.
function ScheduleRow({ f, next, off, onToggle, onEdit, onEditFields }: { f: FollowUpRow; next: string | null; off: boolean; onToggle(on: boolean): void; onEdit(): void; onEditFields(): void }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ gap: space[1] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
        <Text style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>
          {scheduleHeading(f, t)}
        </Text>
        {f.schedule ? <Switch value={f.scheduleOn} onValueChange={onToggle} label={t("followUp.scheduleSwitchA11y", { title: f.title })} disabled={off} /> : null}
        <Btn kind="quiet" disabled={off} label={t("followUp.edit")} a11y={t("followUp.editA11y", { title: f.title })} onPress={onEditFields} />
        <Btn kind="quiet" disabled={off} label={t("followUp.editSchedule")} a11y={t("followUp.editScheduleA11y", { title: f.title })} onPress={onEdit} />
      </View>
      {next ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("followUp.next", { time: next })}</Text> : null}
    </View>
  );
}

// The report of one item: the question, Report now, the latest report (or an earlier one picked from History), the schedule
// line and Remove. The parent keys it by the item, so its picked date and confirmation reset when another item opens.
function ReportPane({ f, env, busy, locked, failure, onReport, onRemove, onToggleSchedule, onEditSchedule, onEditFields, onClose }: {
  f: FollowUpRow; env: RowEnv; busy: boolean; locked: boolean; failure: string | null; onReport(): void; onRemove(): void; onToggleSchedule(on: boolean): void; onEditSchedule(): void; onEditFields(): void; onClose?(): void;
}) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const [picked, setPicked] = useState<string | null>(null);
  const enter = useEnter(true, { appear: !!onClose, distance: 12, reduceMotion });
  const history = useFollowUpHistory(env.repo, f);
  const reports = reportsNewestFirst({ reports: history.reports });
  const shown = reports.find((r) => r.at === picked) ?? reports[0] ?? null;
  const earlier = shown !== null && shown !== reports[0];
  const state = env.stateOf(f);
  const activity = activityText(f, state, t, timeZone, getLanguage());
  const next = nextText(nextShown(f, env.paused, env.now), t, timeZone, getLanguage());
  const head = { fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground } as const;
  return (
    <Animated.View style={[onClose ? enter.style : null, { gap: space[4], padding: space[4], borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }]}>
      <View style={{ gap: space[1] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          {/* The phone Sheet already shows the title. */}
          {onClose ? <View style={{ flex: 1 }} /> : <Text accessibilityRole="header" style={{ ...head, flex: 1 }}>{f.title}</Text>}
          {onClose ? <Btn kind="quiet" label={t("followUp.close")} a11y={t("followUp.closeA11y", { title: f.title })} onPress={onClose} /> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <IdLabel id={f.id} />
          {f.subject !== null ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>#{f.subject}</Text> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], alignItems: "center" }}>
        <ReportButton f={f} state={state} disabled={state !== null || busy || locked} onPress={onReport} />
        {!state && activity ? <Text accessibilityLiveRegion="polite" style={{ fontSize: type.meta.fontSize, color: c.statusWarning }}>{activity}</Text> : null}
      </View>
      <View style={{ gap: space[1] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text accessibilityRole="header" style={{ ...head, flex: 1 }}>{earlier && shown ? t("followUp.earlierOf", { time: whenText(shown.at, timeZone, getLanguage()) }) : t("followUp.latest")}</Text>
          {shown ? <StatusTag status={shown.status} /> : null}
          {earlier ? <Btn kind="quiet" label={t("followUp.latest")} a11y={t("followUp.latestA11y")} onPress={() => setPicked(null)} /> : null}
        </View>
        {shown ? <ReportBody key={shown.at} r={shown} repo={env.repo} loading={history.loading} /> : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("followUp.noReports")}</Text>}
      </View>
      <HistoryList reports={reports} shown={shown} history={history} onPick={setPicked} head={head} />
      <ScheduleRow f={f} next={next} off={busy || locked} onToggle={onToggleSchedule} onEdit={onEditSchedule} onEditFields={onEditFields} />
      {failure ? <InlineError text={failure} /> : null}
      <RemoveRow title={f.title} busy={busy} locked={locked} onRemove={onRemove} />
    </Animated.View>
  );
}

// `stillLocked` is the kept-data lock read at the press (client/kept-locks.ts): Report now, Remove and the schedule switch do
// nothing while it holds. Pause all, Resume all and Add write from the config and the profile, not from kept data.
function useFollowUpActions(repo: string, profile: string | null, stillLocked: () => boolean, onClearedSelection: () => void) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const save = useRpc(profileSave);
  const report = useRpc(followUpReport);
  const remove = useRpc(followUpRemove);
  const scheduleRpc = useRpc(followUpSchedule);
  const [asked, setAsked] = useState<Record<string, number>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  useEffect(() => {
    const waits = Object.values(asked);
    if (!waits.length) return;
    const timer = setTimeout(() => setAsked((a) => Object.fromEntries(Object.entries(a).filter(([, at]) => Date.now() - at < BRIDGE_MS))), BRIDGE_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  const runWrite = async (key: string, work: () => Promise<void>) => {
    setFailure(null);
    setWriting(key);
    try {
      await work();
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setWriting(null);
    }
  };
  const reportNow = (f: FollowUpRow) => stillLocked() ? Promise.resolve() : runWrite(f.id, async () => {
    // An item with no report yet is a trial: the engine also applies the quota rules, and a refusal gives its reason.
    const trial = f.reports.length === 0;
    const r = await report({ repo, id: f.id, ...(trial ? { try: true } : {}) });
    // A refused trial queued nothing, so the button must not show Queued: the toast gives the reason.
    if (trial && !r.queued) {
      toast.show(t("followUp.trialRefused", { why: r.why ?? "" }), { variant: "success" });
      return;
    }
    setAsked((a) => ({ ...a, [f.id]: Date.now() }));
    toast.show(t(r.queued ? "followUp.reportQueued" : "followUp.reportBusy", { title: f.title }), { variant: "success" });
  });
  const removeRow = (f: FollowUpRow) => stillLocked() ? Promise.resolve() : runWrite(f.id, async () => {
    await remove({ repo, id: f.id });
    toast.show(t("followUp.removed", { title: f.title }), { variant: "success" });
    onClearedSelection();
  });
  const toggleRowSchedule = (f: FollowUpRow, on: boolean) => stillLocked() ? Promise.resolve() : runWrite(f.id, async () => {
    await scheduleRpc({ repo, id: f.id, on });
    toast.show(t(on ? "followUp.scheduleTurnedOn" : "followUp.scheduleTurnedOff", { title: f.title }), { variant: "success" });
  });
  const setSchedule = (on: boolean) => {
    if (!profile) return Promise.resolve();
    return runWrite("schedule", async () => {
      await save({ repo, name: profile, changes: { "followUps.schedule": on } });
      await qc.refetchQueries({ queryKey: CONFIG_KEY(repo) });
      toast.show(t(on ? "followUp.resumedDone" : "followUp.pausedDone"), { variant: "success" });
    });
  };
  return { asked, failure, writing, clearFailure: () => setFailure(null), reportNow, removeRow, toggleRowSchedule, setSchedule };
}

function findRow(rows: readonly FollowUpRow[], id: string | null): FollowUpRow | null {
  return id ? rows.find((r) => r.id === id) ?? null : null;
}

function activePhoneSheet(rows: readonly FollowUpRow[], selectedId: string | null, compact: boolean, blocked: boolean): FollowUpRow | null {
  return compact && !blocked ? findRow(rows, selectedId) : null;
}

// The follow-up list of the selected repository: its rows, Pause all or Resume all, and the report of the open row.
export function FollowUps({ repo, rows, locked, selectedId, addOpen, onSelect, onAdd, onBack }: {
  repo: string; rows: readonly FollowUpRow[]; locked: boolean; selectedId: string | null; addOpen: boolean; onSelect(id: string | null): void; onAdd(): void; onBack(): void;
}) {
  // `locked`: the list shows kept data. Reading stays on; the writes that act on a value on screen go off, and the ref lets a handler
  // ask again at the press.
  const lockRef = useLatest(locked);
  const stillLocked = () => lockRef.current;
  const { c, compact } = useUi();
  const t = useT();
  const now = useNow(1000);
  const engine = useContext(RepoEnginesContext).get(repo.toLowerCase());
  const readConfig = useRpc(configGet);
  const markSeen = useMarkSeen();
  const config = useQuery({ queryKey: CONFIG_KEY(repo), queryFn: () => readConfig({ repo }) });
  const paused = valueAt(config.data?.config, "followUps.schedule") === false;
  const profile = config.data?.profile ?? null;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingFieldsId, setEditingFieldsId] = useState<string | null>(null);
  const actions = useFollowUpActions(repo, profile, stillLocked, () => onSelect(null));
  const env: RowEnv = { repo, paused, now, stateOf: (f) => reportRunState(f.id, engine?.runs, engine?.queued, actions.asked[f.id] !== undefined && now - actions.asked[f.id] < BRIDGE_MS) };
  const current = selectedRow(rows, selectedId);
  const editRow = findRow(rows, editingId);
  const editFieldsRow = findRow(rows, editingFieldsId);
  // The phone sheet opens only for the item that was picked, and hides while Add or Edit schedule is open so two modals never stack.
  const sheetRow = activePhoneSheet(rows, selectedId, compact, addOpen || editRow !== null || editFieldsRow !== null);
  const scheduleDisabled = !profile || actions.writing === "schedule";
  const select = (id: string | null) => {
    actions.clearFailure();
    onSelect(id);
  };
  const openRow = (f: FollowUpRow) => {
    select(f.id);
    markSeen(repo, f.id, unseenCardKey(f), latestReport(f)?.at ?? null, stillLocked);
  };
  // `inSheet`: the failure shows inside the sheet, because the page behind a modal sheet is not seen.
  const pane = (row: FollowUpRow | null, inSheet: boolean): ReactNode => row ? (
    <ReportPane key={row.id} f={row} env={env} busy={actions.writing === row.id} locked={locked} failure={inSheet ? actions.failure : null}
      onReport={() => void actions.reportNow(row)} onRemove={() => void actions.removeRow(row)}
      onToggleSchedule={(on) => void actions.toggleRowSchedule(row, on)} onEditSchedule={() => setEditingId(row.id)} onEditFields={() => setEditingFieldsId(row.id)}
      onClose={inSheet ? () => select(null) : undefined} />
  ) : null;
  const list = (
    <View style={{ gap: space[2], flex: 1, minWidth: 0 }}>
      {rows.length ? (
        <>
          <Group>{rows.map((f, i) => <ItemRow key={f.id} f={f} first={i === 0} selected={!compact && current?.id === f.id} env={env} onOpen={() => openRow(f)} />)}</Group>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[2] }}>
            <Text style={{ flex: 1, fontSize: type.meta.fontSize, color: paused ? c.statusWarning : c.foregroundMuted }}>{paused ? t("followUp.allPaused") : t("followUp.localTime")}</Text>
            {paused
              ? <Btn kind="quiet" disabled={scheduleDisabled} label={t("followUp.resumeAll")} a11y={t("followUp.resumeAllA11y")} onPress={() => void actions.setSchedule(true)} />
              : <Btn kind="quiet" disabled={scheduleDisabled} label={t("followUp.pauseAll")} a11y={t("followUp.pauseAllA11y")} onPress={() => void actions.setSchedule(false)} />}
          </View>
          {!profile && config.data ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, paddingHorizontal: space[2] }}>{t("followUp.noProfile")}</Text> : null}
        </>
      ) : (
        <Empty title={t("followUp.empty")} icon="ClipboardList">
          <Btn kind="accent" icon="Plus" label={t("followUp.add")} a11y={t("followUp.addA11y")} onPress={onAdd} />
        </Empty>
      )}
    </View>
  );
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("followUp.title")} count={rows.length} beside={null}
        right={(
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={t("followUp.back")} a11y={t("followUp.backA11y")} onPress={onBack} />
            {rows.length ? <Btn kind="accent" icon="Plus" label={t("followUp.add")} a11y={t("followUp.addA11y")} onPress={onAdd} /> : null}
          </View>
        )} />
      {actions.failure && !sheetRow ? <InlineError text={actions.failure} /> : null}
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
      {editRow ? <EditScheduleSheet key={editRow.id} repo={repo} row={editRow} onSaved={() => setEditingId(null)} onClose={() => setEditingId(null)} /> : null}
      {editFieldsRow ? <EditFollowUpSheet key={editFieldsRow.id} repo={repo} row={editFieldsRow} onSaved={() => setEditingFieldsId(null)} onClose={() => setEditingFieldsId(null)} /> : null}
    </View>
  );
}

// The follow-up entry, the first section of For you: the shared section title and count, one full-width press target of at
// least 44 high, and a decorative chevron centered in the rightmost 44 px (as the In flight toggle).
export function FollowUpEntry({ count, onOpen }: { count: number; onOpen(): void }) {
  const { c } = useUi();
  const t = useT();
  return (
    <Press accessibilityRole="button" accessibilityLabel={t("followUp.entryA11y", { count })} onPress={onOpen}
      style={{ minHeight: 44, justifyContent: "center", borderRadius: radius.control }}>
      <Title text={t("followUp.entry")} count={count}
        right={<View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Icon name="ChevronRight" size={16} color={c.foregroundMuted} /></View>} />
    </Press>
  );
}
