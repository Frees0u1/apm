// The Engine panel: state pill, key-value rows (detail, host, GitHub, profile) and the state's actions, plus its sheets.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  canCancel, ENGINE, engineChips, engineHeader, engineTickNow, engineWord, nonBlockingSet, panelSupervisorMode, parseProviderReason, providerPause, supervisorMode, supervisorStart,
  type EngineStatus, type FeedGateState, type RunRow,
} from "../shared/contracts";
import { useLockedAct, type Act } from "./act";
import { surfaceLocked } from "./kept-locks";
import { FeedGate } from "./FeedGate";
import { OldDataMark } from "./OldDataMark";
import { EngineControlSheet, useControlForm } from "./EngineControl";
import { foldedRows, rateLimitText, timeText, type FoldKey, type StoppedRun } from "./engine-text";
import { useBoardTimeZone } from "./language";
import { EngineChips } from "./EngineChips";
import { useT, type MessageKey } from "./i18n";
import { Btn, IconButton, MONO, Sheet, Skeleton, useUi } from "./kit";
import { NonBlockingControl } from "./NonBlockingControl";
import { Group, Row, Title } from "./panel-kit";
import { SupervisorModeSwitch } from "./SupervisorMode";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

const CONTROL_STATES = ["running", "quota", "paused", "supervisor-missing"];
const SETUP_CMD = "apm-flow setup";
const controlLabel = (state: string, isOffOrDraining: boolean): MessageKey =>
  state === "no-new" ? "engine.control.noNewState" : state === "draining" ? "engine.control.draining" : isOffOrDraining ? "common.resume" : "engine.control.turnOff";

type ActionsIn = { state: string; canControl: boolean; isOffOrDraining: boolean; menuOpen: boolean; busy: boolean; supervisorId?: string; openAgent?: (agentId: string) => void;
  onControl(): void; onTick(): void; onStart(): void; onSetup(): void };
// The state's buttons in one row; no row when the state has none.
function EngineActions(i: ActionsIn) {
  const t = useT();
  const out: ReactNode[] = [];
  if (i.canControl) out.push(<Btn key="engine-ctl" kind="secondary" iconRight="ChevronDown" label={t(controlLabel(i.state, i.isOffOrDraining))} a11y={t("engine.control.menuA11y")} expanded={i.menuOpen} disabled={i.busy} onPress={i.onControl} />);
  if (i.state === "error") out.push(<Btn key="retry" kind="secondary" label={t("engine.action.retryNow")} a11y={t("engine.action.retryNowA11y")} disabled={i.busy} onPress={i.onTick} />);
  if (i.state === "supervisor-missing") out.push(<Btn key="start" kind="accent" label={t("engine.action.startSupervisor")} a11y={t("engine.action.startSupervisorA11y")} disabled={i.busy} onPress={i.onStart} />);
  if (i.state === "unset") out.push(<Btn key="setup" kind="secondary" label={t("engine.action.setUp")} a11y={t("engine.action.setUpA11y")} onPress={i.onSetup} />);
  if (i.supervisorId && i.openAgent) out.push(<Btn key="open" kind="quiet" label={t("engine.action.openSupervisor")} a11y={t("engine.action.openSupervisorA11y")} onPress={() => i.openAgent!(i.supervisorId!)} />);
  return out.length ? <Row><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{out}</View></Row> : null;
}

type Props = { repo: string; data: EngineStatus | null; gate?: FeedGateState; runs: RunRow[] | null; a: Act; openAgent?: (agentId: string) => void; onSettings(): void };

export function EnginePanel(p: Props) {
  const t = useT();
  // The gate is the merge of the status and runs feeds: kept data in either turns every write of the panel off (client/kept-locks.ts).
  const a = useLockedAct(p.a, surfaceLocked("enginePanel", { status: p.gate }));
  return p.data ? <><OldDataMark gate={p.gate} what={t("engine.statusWhat")} /><EngineBody {...p} a={a} data={p.data} /></> : <FeedGate gate={p.gate} what={t("engine.statusWhat")} skeleton={<Skeleton h={72} r={radius.panel} />} />;
}

function EngineBody(p: Props & { data: EngineStatus }) {
  const { c } = useUi();
  const t = useT();
  const tick = useRpc(engineTickNow);
  const pause = useRpc(providerPause);
  const start = useRpc(supervisorStart);
  const [setup, setSetup] = useState(false);
  const form = useControlForm();
  const now = useNow(1000);
  const timeZone = useBoardTimeZone();
  const h = engineHeader(p.data, now, t, timeZone);
  const s = ENGINE[h.state];
  const sup = p.data.panel?.supervisor;
  const busy = !!p.a.busy || p.a.locked;
  const allPause = p.data.pauses.find((e) => !e.provider && !e.expired) ?? null;
  const stoppedRuns: StoppedRun[] = allPause?.stopped ?? [];
  const runsLoading = p.runs === null;
  const liveRuns = (p.runs ?? []).filter(canCancel);
  const isOffOrDraining = Boolean(allPause);
  const actions = (
    <EngineActions
      state={h.state} canControl={CONTROL_STATES.includes(h.state) || isOffOrDraining} isOffOrDraining={isOffOrDraining} menuOpen={form.menu !== "closed"} busy={busy}
      supervisorId={sup?.agentId || sup?.previousAgentId || undefined} openAgent={p.openAgent}
      onControl={() => { if (!p.a.stillLocked()) form.open(); }} onTick={() => void p.a.act("tick", () => tick({ repo: p.repo }))} onStart={() => void p.a.act("start", () => start({ repo: p.repo }))} onSetup={() => setSetup(true)} />
  );
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("engine.title")} right={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View accessibilityLabel={t("engine.stateA11y", { state: engineWord(h.state, t) })} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
            <Icon name={s.icon} size={14} color={c[s.color]} />
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c[s.color] }}>{engineWord(h.state, t)}</Text>
          </View>
        </View>} />
      <EngineRows {...p} h={h} now={now} actions={actions} />
      <EngineControlSheet
        form={form} busy={busy} allPause={allPause} stoppedRuns={stoppedRuns} liveRuns={liveRuns} runsLoading={runsLoading}
        liveCount={runsLoading ? p.data.counts.runs : liveRuns.length}
        onPause={(args, key) => p.a.act(key, () => pause({ repo: p.repo, ...args }))} />
      <Sheet title={t("engine.setup.title")} open={setup} onOpenChange={setSetup} contentContainerStyle={{ gap: space[3] }}>
        <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
          {p.data.host?.checkout ? t("engine.setup.notTicked", { repo: p.repo }) : t("engine.setup.noCheckout", { repo: p.repo })}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2] }}>
          <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{SETUP_CMD}</Text>
          <IconButton icon="Copy" label={t("engine.setup.copyCommand")} onPress={() => void copyText(SETUP_CMD)} />
        </View>
      </Sheet>
    </View>
  );
}

function EngineRows(p: Props & { data: EngineStatus; h: ReturnType<typeof engineHeader>; now: number; actions: ReactNode }) {
  const { c, compact } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const setMode = useRpc(supervisorMode);
  const setNonBlocking = useRpc(nonBlockingSet);
  const panel = p.data.panel;
  const reason = panel?.supervisor?.providerReason;
  const quiet = panel?.supervisor?.quiet;
  const [open, setOpen] = useState(false);
  const health = panel?.health;
  const rate = rateLimitText(health, p.now, t, timeZone);
  const folded = foldedRows(compact, { host: !!health?.host, github: !!rate, profile: !!panel?.profile, provider: !!reason }, !!rate?.limited);
  const at = (k: FoldKey, row: ReactNode) => (folded.includes(k) ? null : row);
  const inFold = (k: FoldKey, row: ReactNode) => (folded.includes(k) ? row : null);
  const hostRow = health?.host ? <Row key="host" dense icon="Server" title={t("engine.row.host")} meta={health.host} /> : null;
  const githubRow = rate ? <Row key="github" dense icon="Github" vendor="github" title={t("common.github")} meta={rate.text} metaColor={rate.limited ? c.statusDanger : undefined} /> : null;
  const profileRow = panel?.profile ? <ProfileRow key="profile" profile={panel.profile} onPress={p.onSettings} /> : null;
  const headroom = reason ? parseProviderReason(reason) : null;
  const headroomLabel = headroom ? t("engine.headroom", { percent: headroom.headroom }) : null;
  const providerRow = reason ? (
    <Row key="provider" dense icon="Shuffle" title={t("engine.row.supervisorProvider")} meta={headroom ? panel?.supervisor?.provider ?? headroom.target : `${panel?.supervisor?.provider ?? ""} · ${reason}`}
      right={headroomLabel ? <EngineChips label={headroomLabel} chips={[{ key: "headroom", label: headroomLabel, tone: "muted" }]} /> : undefined} />
  ) : null;
  const chips = engineChips(p.data, null, null, p.now, { timeZone, tr: t });
  const names: Record<FoldKey, string> = { host: t("engine.row.host"), github: t("common.github"), profile: t("common.profile"), provider: t("engine.row.supervisorProvider") };
  return (
    <Group>
      {chips.length ? <Row first><EngineChips chips={chips} label={p.h.line} /></Row> : <Row first icon="Info" title={p.h.line} />}
      {p.actions}
      {p.h.state !== "unset" ? (
        <Row icon="Bot" title={t("common.supervisor")} right={
          <SupervisorModeSwitch mode={panelSupervisorMode(panel)} disabled={!!p.a.busy || p.a.locked} onSelect={(m) => void p.a.act(`supervisor:${m}`, () => setMode({ repo: p.repo, mode: m }))} />
        } />
      ) : null}
      {p.h.state !== "unset" ? (
        <Row icon="FastForward" title={t("engine.row.nonBlocking")} right={
          <NonBlockingControl
            state={panel?.nonBlocking}
            disabled={!!p.a.busy || p.a.locked}
            onToggle={(enabled) => void p.a.act(`non-blocking:${enabled ? "on" : "off"}`, () => setNonBlocking({ repo: p.repo, enabled }))}
            onSaveWait={(wait) => void p.a.act(`non-blocking:wait:${wait}`, () => setNonBlocking({ repo: p.repo, wait }))}
          />
        } />
      ) : null}
      {(panel?.supervisorDeadLetters ?? 0) > 0 ? <Row icon="TriangleAlert" title={t("engine.deadLetters", { count: panel!.supervisorDeadLetters! })} /> : null}
      {quiet ? (() => {
        const reasonText = t(quiet.reason === "paused" ? "engine.quietReason.paused" : "engine.quietReason.exhausted");
        const providerText = quiet.provider ? t("engine.quietProvider", { provider: quiet.provider }) : null;
        const meta = providerText ? `${providerText} · ${reasonText}` : reasonText;
        const a11yReason = providerText ? `${reasonText}, ${providerText}` : reasonText;
        return <Row icon="Clock" title={quiet.until ? t("engine.quietUntil", { time: timeText(quiet.until, timeZone) }) : t("engine.quietNoEnd")} meta={meta}
          right={<EngineChips label={t("engine.quietReasonA11y", { reason: a11yReason })} chips={[{ key: "quiet", label: reasonText, tone: "muted" }]} />} />;
      })() : null}
      {at("host", hostRow)}
      {at("github", githubRow)}
      {at("profile", profileRow)}
      {at("provider", providerRow)}
      {folded.length ? (
        <Row dense expanded={open} onPress={() => setOpen((v) => !v)} label={t("engine.row.detailsA11y", { names: folded.map((k) => names[k]).join(", ") })} icon="ChevronDown" title={t("engine.row.details")} />
      ) : null}
      {open ? <>{inFold("host", hostRow)}{inFold("github", githubRow)}{inFold("profile", profileRow)}{inFold("provider", providerRow)}</> : null}
    </Group>
  );
}

function ProfileRow({ profile, onPress }: { profile: { name?: string | null; overrides: number }; onPress(): void }) {
  const { c } = useUi();
  const t = useT();
  const overridesCount = t("engine.profile.overrides", { count: profile.overrides });
  const overrides = profile.overrides ? overridesCount : null;
  return (
    <Row dense onPress={onPress} label={t("engine.profile.openA11y", { name: profile.name ?? t("engine.profile.none"), overrides: overridesCount })} icon="SlidersHorizontal" title={t("common.profile")}
      meta={`${profile.name ?? t("engine.profile.noProfile")}${overrides ? ` · ${overrides}` : ""}`} metaColor={overrides ? c.statusWarning : undefined} />
  );
}
