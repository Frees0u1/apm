// The Engine panel: state pill, key-value rows (detail, host, GitHub, profile) and the state's actions, plus its sheets.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  canCancel, ENGINE, engineChips, engineHeader, engineTickNow, nonBlockingSet, panelSupervisorMode, parseProviderReason, providerPause, supervisorMode, supervisorStart,
  type EngineStatus, type FeedGateState, type RunRow,
} from "../shared/contracts";
import type { Act } from "./act";
import { FeedGate } from "./FeedGate";
import { EngineControlSheet, useControlForm } from "./EngineControl";
import { foldedRows, plural, rateLimitText, type FoldKey, type StoppedRun } from "./engine-text";
import { EngineChips } from "./EngineChips";
import { Btn, IconButton, MONO, Sheet, Skeleton, useUi } from "./kit";
import { NonBlockingControl } from "./NonBlockingControl";
import { Group, Row, Title } from "./panel-kit";
import { SupervisorModeSwitch } from "./SupervisorMode";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

const CONTROL_STATES = ["running", "quota", "paused", "supervisor-missing"];
const controlLabel = (state: string, isOffOrDraining: boolean) =>
  state === "no-new" ? "No new work" : state === "draining" ? "Draining" : isOffOrDraining ? "Resume" : "Turn off";

type ActionsIn = { state: string; canControl: boolean; isOffOrDraining: boolean; menuOpen: boolean; busy: boolean; supervisorId?: string; openAgent?: (agentId: string) => void;
  onControl(): void; onTick(): void; onStart(): void; onSetup(): void };
// The state's buttons in one row; no row when the state has none.
function EngineActions(i: ActionsIn) {
  const out: ReactNode[] = [];
  if (i.canControl) out.push(<Btn key="engine-ctl" kind="secondary" iconRight="ChevronDown" label={controlLabel(i.state, i.isOffOrDraining)} a11y="Engine on/off menu" expanded={i.menuOpen} disabled={i.busy} onPress={i.onControl} />);
  if (i.state === "error") out.push(<Btn key="retry" kind="secondary" label="Retry now" a11y="Tick the engine now" disabled={i.busy} onPress={i.onTick} />);
  if (i.state === "supervisor-missing") out.push(<Btn key="start" kind="accent" label="Start supervisor" a11y="Start the supervisor agent" disabled={i.busy} onPress={i.onStart} />);
  if (i.state === "unset") out.push(<Btn key="setup" kind="secondary" label="Set up" a11y="How to set up APM here" onPress={i.onSetup} />);
  if (i.supervisorId && i.openAgent) out.push(<Btn key="open" kind="quiet" label="Open supervisor" a11y="Open the supervisor's conversation" onPress={() => i.openAgent!(i.supervisorId!)} />);
  return out.length ? <Row><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{out}</View></Row> : null;
}

type Props = { repo: string; data: EngineStatus | null; gate?: FeedGateState; runs: RunRow[] | null; a: Act; openAgent?: (agentId: string) => void; onSettings(): void };

export function EnginePanel(p: Props) {
  return p.data ? <EngineBody {...p} data={p.data} /> : <FeedGate gate={p.gate} what="the APM status" skeleton={<Skeleton h={72} r={radius.panel} />} />;
}

function EngineBody(p: Props & { data: EngineStatus }) {
  const { c } = useUi();
  const tick = useRpc(engineTickNow);
  const pause = useRpc(providerPause);
  const start = useRpc(supervisorStart);
  const [setup, setSetup] = useState(false);
  const form = useControlForm();
  const now = useNow(1000);
  const h = engineHeader(p.data, now);
  const s = ENGINE[h.state];
  const sup = p.data.panel?.supervisor;
  const busy = !!p.a.busy;
  const allPause = p.data.pauses.find((e) => !e.provider && !e.expired) ?? null;
  const stoppedRuns: StoppedRun[] = allPause?.stopped ?? [];
  const runsLoading = p.runs === null;
  const liveRuns = (p.runs ?? []).filter(canCancel);
  const isOffOrDraining = Boolean(allPause);
  const actions = (
    <EngineActions
      state={h.state} canControl={CONTROL_STATES.includes(h.state) || isOffOrDraining} isOffOrDraining={isOffOrDraining} menuOpen={form.menu !== "closed"} busy={busy}
      supervisorId={sup?.agentId || sup?.previousAgentId || undefined} openAgent={p.openAgent}
      onControl={form.open} onTick={() => void p.a.act("tick", () => tick({ repo: p.repo }))} onStart={() => void p.a.act("start", () => start({ repo: p.repo }))} onSetup={() => setSetup(true)} />
  );
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Engine" right={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View accessibilityLabel={`Engine state: ${s.word}`} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
            <Icon name={s.icon} size={14} color={c[s.color]} />
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c[s.color] }}>{s.word}</Text>
          </View>
        </View>} />
      <EngineRows {...p} h={h} now={now} actions={actions} />
      <EngineControlSheet
        form={form} busy={busy} allPause={allPause} stoppedRuns={stoppedRuns} liveRuns={liveRuns} runsLoading={runsLoading}
        liveCount={runsLoading ? p.data.counts.runs : liveRuns.length}
        onPause={(args, key) => p.a.act(key, () => pause({ repo: p.repo, ...args }))} />
      <Sheet title="Set up APM here" open={setup} onOpenChange={setSetup} contentContainerStyle={{ gap: space[3] }}>
        <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
          {p.data.host?.checkout ? `The engine has not ticked in ${p.repo} yet. Run setup in its checkout:` : `This host has no checkout of ${p.repo}. Open one as a Paseo workspace, then run setup in it:`}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2] }}>
          <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>apm-flow setup</Text>
          <IconButton icon="Copy" label="Copy command" onPress={() => void copyText("apm-flow setup")} />
        </View>
      </Sheet>
    </View>
  );
}

function EngineRows(p: Props & { data: EngineStatus; h: ReturnType<typeof engineHeader>; now: number; actions: ReactNode }) {
  const { c, compact } = useUi();
  const setMode = useRpc(supervisorMode);
  const setNonBlocking = useRpc(nonBlockingSet);
  const panel = p.data.panel;
  const reason = panel?.supervisor?.providerReason;
  const quiet = panel?.supervisor?.quiet;
  const [open, setOpen] = useState(false);
  const health = panel?.health;
  const rate = rateLimitText(health, p.now);
  const folded = foldedRows(compact, { host: !!health?.host, github: !!rate, profile: !!panel?.profile, provider: !!reason }, !!rate?.limited);
  const at = (k: FoldKey, row: ReactNode) => (folded.includes(k) ? null : row);
  const inFold = (k: FoldKey, row: ReactNode) => (folded.includes(k) ? row : null);
  const hostRow = health?.host ? <Row key="host" dense icon="Server" title="Host" meta={health.host} /> : null;
  const githubRow = rate ? <Row key="github" dense icon="Github" vendor="github" title="GitHub" meta={rate.text} metaColor={rate.limited ? c.statusDanger : undefined} /> : null;
  const profileRow = panel?.profile ? <ProfileRow key="profile" profile={panel.profile} onPress={p.onSettings} /> : null;
  const headroom = reason ? parseProviderReason(reason) : null;
  const providerRow = reason ? (
    <Row key="provider" dense icon="Shuffle" title="Supervisor provider" meta={headroom ? panel?.supervisor?.provider ?? headroom.target : `${panel?.supervisor?.provider ?? ""} · ${reason}`}
      right={headroom ? <EngineChips label={`${headroom.headroom}% headroom`} chips={[{ key: "headroom", label: `${headroom.headroom}% headroom`, tone: "muted" }]} /> : undefined} />
  ) : null;
  const chips = engineChips(p.data, null, null, p.now);
  const names = { host: "Host", github: "GitHub", profile: "Profile", provider: "Supervisor provider" } as const;
  return (
    <Group>
      {chips.length ? <Row first><EngineChips chips={chips} label={p.h.line} /></Row> : <Row first icon="Info" title={p.h.line} />}
      {p.actions}
      {p.h.state !== "unset" ? (
        <Row icon="Bot" title="Supervisor" right={
          <SupervisorModeSwitch mode={panelSupervisorMode(panel)} disabled={!!p.a.busy} onSelect={(m) => void p.a.act(`supervisor:${m}`, () => setMode({ repo: p.repo, mode: m }))} />
        } />
      ) : null}
      {p.h.state !== "unset" ? (
        <Row icon="FastForward" title="Non-blocking" right={
          <NonBlockingControl
            state={panel?.nonBlocking}
            disabled={!!p.a.busy}
            onToggle={(enabled) => void p.a.act(`non-blocking:${enabled ? "on" : "off"}`, () => setNonBlocking({ repo: p.repo, enabled }))}
            onSaveWait={(wait) => void p.a.act(`non-blocking:wait:${wait}`, () => setNonBlocking({ repo: p.repo, wait }))}
          />
        } />
      ) : null}
      {(panel?.supervisorDeadLetters ?? 0) > 0 ? <Row icon="TriangleAlert" title={`${panel?.supervisorDeadLetters} dead ${panel?.supervisorDeadLetters === 1 ? "letter" : "letters"}`} /> : null}
      {quiet ? <Row icon="Clock" title={quiet.until ? `Quiet until ${new Date(quiet.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Quiet"}
        right={<EngineChips label={`Reason: ${quiet.reason}`} chips={[{ key: "quiet", label: quiet.reason, tone: "muted" }]} />} /> : null}
      {at("host", hostRow)}
      {at("github", githubRow)}
      {at("profile", profileRow)}
      {at("provider", providerRow)}
      {folded.length ? (
        <Row dense expanded={open} onPress={() => setOpen((v) => !v)} label={`Details, ${folded.map((k) => names[k]).join(", ")}`} icon="ChevronDown" title="Details" />
      ) : null}
      {open ? <>{inFold("host", hostRow)}{inFold("github", githubRow)}{inFold("profile", profileRow)}{inFold("provider", providerRow)}</> : null}
    </Group>
  );
}

function ProfileRow({ profile, onPress }: { profile: { name?: string | null; overrides: number }; onPress(): void }) {
  const { c } = useUi();
  const overrides = profile.overrides ? plural(profile.overrides, "override") : null;
  return (
    <Row dense onPress={onPress} label={`Profile ${profile.name ?? "none"}, ${plural(profile.overrides, "override")}. Open the APM configuration`} icon="SlidersHorizontal" title="Profile"
      meta={`${profile.name ?? "no profile"}${overrides ? ` · ${overrides}` : ""}`} metaColor={overrides ? c.statusWarning : undefined} />
  );
}
