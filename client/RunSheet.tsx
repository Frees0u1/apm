// The run sheet (9.3.3): timeline, delivery sources, and Retry / Hand off / Cancel / Open conversation. Hand off is
// the only way a run waiting for quota moves to another provider: the engine itself waits in place.
import { useRpc } from "@getpaseo/plugin/client";
import type { ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  canCancel, canHandOff, canRetry, clock, eventText, needsAttention, runCancel, runGet, runHandoff, runRetry, startedByText,
  type RunDetail, type RunRow, type RuntimeEntry,
} from "../shared/contracts";
import type { Act } from "./act";
import { Btn, InlineError, MONO, msg, Sheet, Skeleton, useUi } from "./kit";
import { RunDiagnostics } from "./RunDenials";
import { RunAvatar, runAge, runTitle, StatePill } from "./run-ui";
import { space, type } from "./tokens";
import { useNow } from "./useNow";
import { RunWorkButtons } from "./WorkClose";

type Shown = { key: string; data?: RunDetail; error?: string };
const FAILED_STATES = ["lost", "no_report", "failed"];

// The run's detail, fetched again when the run changes state. It belongs to one run in one state; a change of either shows the
// loading block again and clears "sure" (the cancel confirmation). Closing drops the detail, so a reopen shows loading again.
function useRunDetail(repo: string, r: RunRow | null) {
  const get = useRpc(runGet);
  const [detail, setDetail] = useState<Shown | null>(null);
  const [sure, setSure] = useState(false);
  const detailKey = r ? `${r.run}:${r.state}` : null;
  const [sureKey, setSureKey] = useState(detailKey);
  if (sureKey !== detailKey) {
    setSureKey(detailKey);
    setSure(false);
    if (detailKey === null) setDetail(null);
  }
  useEffect(() => {
    if (!r) return;
    let live = true;
    const key = `${r.run}:${r.state}`;
    get({ repo, run: r.run }).then((d) => live && setDetail({ key, data: d as RunDetail }), (e) => live && setDetail({ key, error: msg(e) }));
    return () => { live = false; };
  }, [r?.run, r?.state]); // eslint-disable-line react-hooks/exhaustive-deps -- refetch when the run changes state
  return { shown: detail && detail.key === detailKey ? detail : null, sure, setSure };
}

export function RunSheet(p: { repo: string; run: RunRow | null; runtime: RuntimeEntry[] | null; me: string | null; a: Act; toast: ToastApi; openAgent?: (agentId: string) => void; onClose(): void }) {
  const r = p.run;
  const { shown, sure, setSure } = useRunDetail(p.repo, r);
  const now = useNow(1000);
  return (
    <Sheet title={r ? runTitle(r) : "Run"} open={!!r} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ gap: space[3] }}>
      {r ? (
        <>
          <RunHeadline r={r} me={p.me} now={now} />
          <RunTimeline shown={shown} now={now} />
          <DeliveryLine r={r} />
          <RunDiagnostics evidence={r.delivery?.evidence} denials={r.denials} />
          {canHandOff(r) ? <HandOff {...p} r={r} now={now} /> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
            <RunButtons {...p} r={r} sure={sure} onSure={() => setSure(true)} />
            <RunWorkButtons repo={p.repo} issue={r.ref?.issue ?? null} state={r.state} runtime={p.runtime} a={p.a} toast={p.toast} onClose={p.onClose} />
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

function RunHeadline({ r, me, now }: { r: RunRow; me: string | null; now: number }) {
  const { c } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <RunAvatar r={r} />
      <View style={{ flex: 1 }}><Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{`run ${r.run} · ${[r.provider, r.model].filter(Boolean).join(" · ")} · attempt ${r.attempt} · started by ${startedByText(r, me)} ${runAge(r, now)} ago`}</Text></View>
      <StatePill state={r.state} run={r} />
    </View>
  );
}

function RunTimeline({ shown, now }: { shown: Shown | null; now: number }) {
  const { c } = useUi();
  if (shown?.error) return <View style={{ gap: space[1] }}><InlineError text={`Couldn't read the run: ${shown.error}`} /></View>;
  if (!shown?.data) return <View style={{ gap: space[1] }}><Skeleton h={56} /></View>;
  return (
    <View style={{ gap: space[1] }}>
      {shown.data.events.filter((e) => e.kind !== "run.update").map((e, i) => (
        <View key={i} style={{ flexDirection: "row", gap: space[3] }}>
          <Text style={{ width: 44, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{e.at ? clock(e.at, now) : ""}</Text>
          <Text selectable style={{ flex: 1, fontSize: type.body.fontSize, color: e.to && FAILED_STATES.includes(e.to) ? c.statusDanger : c.foreground }}>{eventText(e)}</Text>
        </View>
      ))}
    </View>
  );
}

// Where the run's report came from, once there is a delivery or the run lost its report.
function DeliveryLine({ r }: { r: RunRow }) {
  const { c } = useUi();
  const del = r.delivery;
  if (!del && !["lost", "no_report"].includes(r.state)) return null;
  const checked = Array.isArray(del?.checked) ? (del!.checked as unknown[]).map(String).join(" · ") : null;
  return (
    <Text selectable style={{ fontSize: type.meta.fontSize, color: needsAttention(r) ? c.statusDanger : c.foregroundMuted }}>
      Delivery: {del?.source ? `report from ${del.source}` : "no report yet"}{checked ? ` · checked ${checked}` : ""}{del?.lastError ? ` · ${del.lastError}` : ""}{del?.publishError ? ` · publish failed: ${del.publishError}` : ""}
    </Text>
  );
}

// A run waiting for quota: wait in place, or hand it to a provider that has quota.
function HandOff(p: { repo: string; r: RunRow; now: number; a: Act; onClose(): void }) {
  const { c } = useUi();
  const handoff = useRpc(runHandoff);
  const { r } = p;
  const targets = r.handoff ?? [];
  return (
    <View style={{ gap: space[2] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>
        {`Waiting for ${r.queueReason?.pool ?? r.provider ?? "its provider"} quota${r.queueReason?.resetsAt ? ` (resets ${clock(r.queueReason.resetsAt, p.now)})` : ""}. It resumes here by itself, or hand it off to a provider with quota:`}
      </Text>
      {targets.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {targets.map((t) => (
            <Btn key={t.target} kind={t.available ? "secondary" : "quiet"} label={`Hand off to ${t.target}${t.available ? "" : " (no quota)"}`} a11y={`Hand off ${runTitle(r)} to ${t.target}`} disabled={!!p.a.busy}
              onPress={() => void p.a.act(r.run, () => handoff({ repo: p.repo, run: r.run, to: t.target })).then((ok) => ok && p.onClose())} />
          ))}
        </View>
      ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No other provider in the active profile.</Text>}
    </View>
  );
}

// Retry, Open conversation and Cancel (which asks once more before it cancels).
function RunButtons(p: { repo: string; r: RunRow; a: Act; sure: boolean; onSure(): void; openAgent?: (agentId: string) => void; onClose(): void }) {
  const retry = useRpc(runRetry);
  const cancel = useRpc(runCancel);
  const { r } = p;
  const busy = !!p.a.busy;
  const then = (call: () => Promise<{ message?: string }>) => () => void p.a.act(r.run, call).then((ok) => ok && p.onClose());
  return (
    <>
      {canRetry(r) ? <Btn kind="accent" label="Retry" a11y={`Retry ${runTitle(r)}`} disabled={busy} onPress={then(() => retry({ repo: p.repo, run: r.run }))} /> : null}
      {r.agentId && p.openAgent ? <Btn kind="secondary" label="Open conversation" a11y="Open the agent's conversation" onPress={() => { p.onClose(); p.openAgent!(r.agentId!); }} /> : null}
      {canCancel(r) && p.sure ? <Btn kind="danger" label="Cancel the run and archive its agent" a11y="Confirm cancel" disabled={busy} onPress={then(() => cancel({ repo: p.repo, run: r.run }))} /> : null}
      {canCancel(r) && !p.sure ? <Btn kind="quiet" label="Cancel run" a11y={`Cancel ${runTitle(r)}`} onPress={p.onSure} /> : null}
    </>
  );
}
