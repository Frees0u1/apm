// The task brief (docs/design.md 10.11): one item's whole timeline from `apm.line.brief`, the pressed run selected, and the
// selected run's delivery sources and Retry / Hand off / Cancel / Open conversation. Hand off is the only way a run waiting
// for quota moves to another provider: the engine itself waits in place. A run with no issue (setup) has no item: the sheet
// shows that run's own events. The Runs row, an Agents robot, an Agents crate and the Agents footer's Issue history open it
// (a `BriefTarget`); a run the runs feed does not hold has no action.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Image, Text, View } from "react-native";
import type { LineBrief } from "../shared/agents-line";
import {
  ago, clock, eventText, formatNonBlockingWait, lineBrief, needsAttention, runCancel, runGet, runHandoff, runRetry, startedByText, workHandoff,
  type QueuedJob, type RunDetail, type RunRow, type RuntimeEntry,
} from "../shared/contracts";
import type { Act } from "./act";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Btn, InlineError, MONO, msg, Sheet, Skeleton, useUi } from "./kit";
import { RunDiagnostics } from "./RunDenials";
import { RunAvatar, runTitle, StatePill } from "./run-ui";
import { briefActions, briefView, handOffTargetLabel, handOffText, headlineAge, headlineText, carriesDiagnostics, queuedHandoffOf, queuedWaitText, staleCredentialsText, withDiagnostics, type BriefRow, type BriefTarget } from "./task-brief";
import { optical, radius, space, type } from "./tokens";
import { useConfirm } from "./useConfirm";
import { useNow } from "./useNow";
import { RunWorkButtons } from "./WorkClose";

type Shown<T> = { key: string; data?: T; error?: string };
const FAILED_STATES = ["lost", "no_report", "failed"];
const TIME_W = 68; // the time column; a wait's dashed segment lines up with the text after it, so the lane mark's column is not counted

// A read that belongs to one key (a run in one state, or an item and the run it selects): a change of it shows the loading
// block again, and the read runs again.
function useKeyedRead<T>(key: string | null, read: () => Promise<T>): Shown<T> | null {
  const [shown, setShown] = useState<Shown<T> | null>(null);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    read().then((data) => live && setShown({ key, data }), (e) => live && setShown({ key, error: msg(e) }));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- refetch when the key changes
  return shown && shown.key === key ? shown : null;
}

const readKey = (t: BriefTarget) => (t.row ? `${t.row.run}:${t.row.state}` : `${t.issue}:${t.run}`);

type Props = {
  repo: string; target: BriefTarget | null; runtime: RuntimeEntry[] | null; me: string | null; a: Act; toast: ToastApi;
  runs?: RunRow[] | null; queued?: QueuedJob[] | null;
  openAgent?: (agentId: string) => void; onClose(): void;
};

export function TaskBrief(p: Props) {
  const t = useT();
  const target = p.target;
  const now = useNow(1000);
  return (
    <Sheet title={target?.title ?? t("brief.run")} open={!!target} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ gap: space[3] }}>
      {target ? (
        <>
          {target.row ? <RunHeadline r={target.row} me={p.me} now={now} /> : target.sub ? <Note text={target.sub} /> : null}
          {target.issue !== null ? <BriefBody {...p} t={target} issue={target.issue} now={now} /> : <SingleRun {...p} t={target} now={now} />}
        </>
      ) : null}
    </Sheet>
  );
}

type Body = Props & { t: BriefTarget; now: number };

// The item's timeline, then any queued implementer handoff controls, then the selected run's own details and actions.
// The brief read decides only the timeline: the details and actions are drawn once, here, whatever the read does
// (loading, error or data).
function BriefBody(p: Body & { issue: number }) {
  const row = p.t.row;
  const runHandlesHandoff = !!row && briefActions(row, p.t.run).handOff;
  const queuedJob = runHandlesHandoff ? null : queuedHandoffOf(p.issue, p.queued, p.runs);
  return (
    <>
      <BriefTimeline {...p} />
      {queuedJob ? <QueuedHandOff {...p} job={queuedJob} /> : null}
      <Selected {...p} />
    </>
  );
}

function BriefTimeline(p: Body & { issue: number }) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const read = useRpc(lineBrief);
  const shown = useKeyedRead(readKey(p.t), () => read({ repo: p.repo, issue: p.issue }) as Promise<LineBrief>);
  if (shown?.error) return <InlineError text={t("brief.readFailed", { error: shown.error })} />;
  if (!shown?.data) return <Skeleton h={120} />;
  const brief = shown.data;
  const { rows } = briefView(t, brief, p.t.run, p.now, { me: p.me, timeZone });
  return (
    <>
      {brief.truncated ? <Note text={t("brief.truncated")} /> : null}
      {rows.length ? <Timeline rows={rows} /> : <Note text={t("brief.empty")} />}
    </>
  );
}

// A run with no issue: its own events, with the same details and actions.
function SingleRun(p: Body) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const { c } = useUi();
  const get = useRpc(runGet);
  const run = p.t.run;
  const shown = useKeyedRead(run && readKey(p.t), () => get({ repo: p.repo, run: run! }) as Promise<RunDetail>);
  return (
    <>
      {!run ? <Note text={t("brief.runUnavailable")} /> : shown?.error ? <InlineError text={t("brief.runReadFailed", { error: shown.error })} /> : !shown?.data ? <Skeleton h={56} /> : (
        <View style={{ gap: space[1] }}>
          {shown.data.events.filter((e) => e.kind !== "run.update").map((e, i) => (
            <View key={i} style={{ flexDirection: "row", gap: space[3] }}>
              <Text style={{ width: TIME_W, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{e.at ? clock(e.at, p.now, t, timeZone) : ""}</Text>
              <Text selectable style={{ flex: 1, fontSize: type.body.fontSize, color: e.to && FAILED_STATES.includes(e.to) ? c.statusDanger : c.foreground }}>{eventText(e, t)}</Text>
            </View>
          ))}
        </View>
      )}
      <Selected {...p} detail={shown} />
    </>
  );
}

// The selected run's delivery and actions: only for the run the brief selects, never for another run of the timeline, and
// only when the runs feed holds its row. The feed row is compact (no `checked`, `evidence` or `denials`): the delivery and
// denials come from the run's own record (`apm.run.get`), which a run with no issue already reads for its events (`detail`).
// While the record loads, or when its read fails, the feed row stands.
function Selected(p: Body & { detail?: Shown<RunDetail> | null }) {
  const get = useRpc(runGet);
  const row = p.t.row;
  const own = useKeyedRead(p.detail === undefined && row && !carriesDiagnostics(row) ? readKey(p.t) : null, () => get({ repo: p.repo, run: row!.run }) as Promise<RunDetail>);
  if (!row) return null;
  const r = withDiagnostics(row, (p.detail === undefined ? own : p.detail)?.data?.run);
  const act = briefActions(r, p.t.run);
  return (
    <>
      {r.userWaitSuspended ? <UserWaitSuspendedCallout r={r} now={p.now} /> : null}
      <DeliveryLine r={r} />
      <RunDiagnostics evidence={r.delivery?.evidence} denials={r.denials} />
      {act.handOff ? <HandOff {...p} r={r} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        <RunButtons key={readKey(p.t)} {...p} r={r} act={act} />
        {p.t.run !== r.run ? null : <RunWorkButtons repo={p.repo} issue={r.ref?.issue ?? null} state={r.state} runtime={p.runtime} a={p.a} toast={p.toast} onClose={p.onClose} />}
      </View>
    </>
  );
}

function Note({ text }: { text: string }) {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{text}</Text>;
}

// One column, the time on the left, the lane mark and its line between time and text: the same on a phone and wide.
function Timeline({ rows }: { rows: BriefRow[] }) {
  const t = useT();
  const { c } = useUi();
  return (
    <View style={{ gap: space[2] }}>
      {rows.map((row, i) => {
        if (row.kind === "round") return <Text key={`r${i}`} style={{ marginTop: space[2], fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("brief.round", { round: row.round })}</Text>;
        if (row.kind === "gap") return <Dashed key={`g${i}`} text={row.text} label={row.label} />;
        return (
          <View key={row.key} accessible accessibilityLabel={row.label} style={{ flexDirection: "row", gap: space[3], opacity: row.selected || row.run === null ? 1 : 0.85 }}>
            <Text style={{ width: TIME_W, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{row.time}</Text>
            <Mark key={row.avatar ?? "badge"} row={row} />
            <View style={{ flex: 1, gap: optical }}>
              <Text selectable style={{ fontSize: type.body.fontSize, fontWeight: row.selected ? "600" : "400", color: row.fail ? c.statusDanger : c.foreground }}>{`${row.fail ? "✕ " : ""}${row.title}`}</Text>
              {row.detail ? <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{row.detail}</Text> : null}
              {row.waits.map((w, j) => <Dashed key={j} text={w.text} label={w.label} />)}
            </View>
          </View>
        );
      })}
    </View>
  );
}

// The lane mark of a node: the badge disc, or the GitHub avatar of a person who decided (the disc again when the image fails).
function Mark({ row }: { row: Extract<BriefRow, { kind: "node" }> }) {
  const { c } = useUi();
  const [failed, setFailed] = useState(false);
  if (row.avatar && !failed) {
    return <Image source={{ uri: `https://github.com/${encodeURIComponent(row.avatar)}.png?size=40` }} accessibilityIgnoresInvertColors onError={() => setFailed(true)} style={{ width: 20, height: 20, borderRadius: radius.pill }} />;
  }
  return (
    <View style={{ width: 20, height: 20, borderRadius: radius.pill, backgroundColor: row.badge.color, alignItems: "center", justifyContent: "center", borderWidth: row.selected ? 2 : 0, borderColor: c.foreground }}>
      <Icon name={row.badge.icon} size={11} color="#fff" />
    </View>
  );
}

// A wait: a dashed segment with its length, one short line. `label` is the full text for a screen reader (a permission's whole command).
function Dashed({ text, label }: { text: string; label?: string }) {
  const { c } = useUi();
  return (
    <View accessible accessibilityLabel={label ?? text} style={{ marginLeft: TIME_W + space[3], borderLeftWidth: 2, borderStyle: "dashed", borderColor: c.border, paddingLeft: space[2] }}>
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{text}</Text>
    </View>
  );
}

function RunHeadline({ r, me, now }: { r: RunRow; me: string | null; now: number }) {
  const t = useT();
  const { c } = useUi();
  const h = headlineText(t, r, startedByText(r, me, t), headlineAge(r, now, t));
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <RunAvatar r={r} />
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, color: c.foreground }}>{h.who}</Text>
        <Text selectable numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{h.meta}</Text>
      </View>
      <StatePill state={r.state} run={r} />
    </View>
  );
}

function UserWaitSuspendedCallout({ r, now }: { r: RunRow; now: number }) {
  const t = useT();
  const { c } = useUi();
  const uws = r.userWaitSuspended!;
  const pending = uws.pendingResume;
  const heading = pending ? t("brief.suspended.answered") : t("brief.suspended.title");
  const detail = pending
    ? t("brief.suspended.answeredDetail", { answer: pending.answer, role: r.role })
    : t("brief.suspended.detail", { reason: uws.reason, wait: formatNonBlockingWait(uws.thresholdMinutes), since: ago(uws.since, now, t), role: r.role });
  return (
    <View style={{ backgroundColor: c.surface1, borderRadius: radius.control, borderWidth: 1, borderColor: pending ? c.border : c.statusWarning, padding: space[3], gap: space[1] }}>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: pending ? c.foreground : c.statusWarning }}>{heading}</Text>
      <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{detail}</Text>
    </View>
  );
}

// Where the run's report came from, once there is a delivery or the run lost its report.
function DeliveryLine({ r }: { r: RunRow }) {
  const t = useT();
  const { c } = useUi();
  const del = r.delivery;
  if (!del && !["lost", "no_report"].includes(r.state)) return null;
  const checked = Array.isArray(del?.checked) ? (del!.checked as unknown[]).map(String).join(" · ") : null;
  const what = del?.source ? t("brief.delivery.from", { source: del.source }) : t("brief.delivery.none");
  return (
    <Text selectable style={{ fontSize: type.meta.fontSize, color: needsAttention(r) ? c.statusDanger : c.foregroundMuted }}>
      {t("brief.delivery.line", { what })}{checked ? ` · ${t("brief.delivery.checked", { checked })}` : ""}{del?.lastError ? ` · ${del.lastError}` : ""}{del?.publishError ? ` · ${t("brief.delivery.publishFailed", { error: del.publishError })}` : ""}
    </Text>
  );
}

// A queued implementer waiting on a blocked pinned provider: wait reason and Hand off buttons before any quota card opens.
function QueuedHandOff(p: Body & { job: QueuedJob }) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const { c } = useUi();
  const handoff = useRpc(workHandoff);
  const { job } = p;
  const issue = job.issue!;
  const targets = job.handoff ?? [];
  return (
    <View style={{ gap: space[2] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>
        {queuedWaitText(t, job, p.now, timeZone)}
      </Text>
      {targets.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {targets.map((to) => (
            <Btn key={to.target} kind={to.available ? "secondary" : "quiet"} label={handOffTargetLabel(t, to)} a11y={t("brief.handOff.a11y", { run: `#${issue}`, target: to.target })} disabled={!!p.a.busy}
              onPress={() => void p.a.act(`handoff:${issue}`, () => handoff({ repo: p.repo, issue, to: to.target })).then((ok) => ok && p.onClose())} />
          ))}
        </View>
      ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("brief.handOff.noProvider")}</Text>}
    </View>
  );
}

// A run waiting for quota: wait in place, or hand it to a provider that has quota.
function HandOff(p: Body & { r: RunRow }) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const { c } = useUi();
  const handoff = useRpc(runHandoff);
  const { r } = p;
  const targets = r.handoff ?? [];
  return (
    <View style={{ gap: space[2] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>
        {r.queueReason?.kind === "stale-credentials"
          ? staleCredentialsText(t, r.queueReason.pool, (r.provider ?? r.queueReason.pool).split(":")[0]!)
          : handOffText(t, r.queueReason?.pool ?? r.provider ?? t("brief.handOff.itsProvider"), r.queueReason?.resetsAt ? clock(r.queueReason.resetsAt, p.now, t, timeZone) : null)}
      </Text>
      {targets.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {targets.map((to) => (
            <Btn key={to.target} kind={to.available ? "secondary" : "quiet"} label={t(to.available ? "brief.handOff.to" : "brief.handOff.toNoQuota", { target: to.target })} a11y={t("brief.handOff.a11y", { run: runTitle(r), target: to.target })} disabled={!!p.a.busy}
              onPress={() => void p.a.act(r.run, () => handoff({ repo: p.repo, run: r.run, to: to.target })).then((ok) => ok && p.onClose())} />
          ))}
        </View>
      ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("brief.handOff.noProvider")}</Text>}
    </View>
  );
}

// Retry, Open conversation and Cancel (which asks once more before it cancels).
function RunButtons(p: Body & { r: RunRow; act: ReturnType<typeof briefActions> }) {
  const t = useT();
  const retry = useRpc(runRetry);
  const cancel = useRpc(runCancel);
  const { r, act } = p;
  const busy = !!p.a.busy;
  // The cancel confirmation belongs to one run in one state: the parent keys this component on both.
  const confirm = useConfirm(null);
  const sure = confirm.armed !== null;
  const then = (call: () => Promise<{ message?: string }>) => () => void p.a.act(r.run, call).then((ok) => ok && p.onClose());
  return (
    <>
      {act.retry ? <Btn kind="accent" label={t("common.retry")} a11y={t("common.retryWhat", { what: runTitle(r) })} disabled={busy} onPress={then(() => retry({ repo: p.repo, run: r.run }))} /> : null}
      {act.open && p.openAgent ? <Btn kind="secondary" label={t("brief.openConversation")} a11y={t("brief.openConversationA11y")} onPress={() => { p.onClose(); p.openAgent!(r.agentId!); }} /> : null}
      {act.cancel && sure ? <Btn kind="danger" label={t("brief.cancel.yes")} a11y={t("brief.cancel.yesA11y")} disabled={busy} onPress={then(() => cancel({ repo: p.repo, run: r.run }))} /> : null}
      {act.cancel && sure ? <Btn kind="quiet" label={t("brief.cancel.keep")} a11y={t("brief.cancel.keepA11y")} onPress={confirm.clear} /> : null}
      {act.cancel && !sure ? <Btn kind="quiet" label={t("brief.cancel.run")} a11y={t("brief.cancel.runA11y", { run: runTitle(r) })} onPress={() => confirm.press(r.run)} /> : null}
    </>
  );
}
