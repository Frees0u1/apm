// The Engine panel: state pill, key-value rows (detail, host, GitHub, profile) and the state's actions, plus its sheets.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  canCancel, ENGINE, engineHeader, engineTickNow, panelSupervisorMode, providerPause, refText, runLabel, supervisorMode, supervisorStart,
  type EngineStatus, type RunRow,
} from "../shared/contracts";
import type { Act } from "./act";
import { Btn, IconButton, MONO, PickRow, Sheet, Skeleton, useUi } from "./kit";
import { Group, Meta, plural, Row, Title } from "./panel-kit";
import { SupervisorModeSwitch } from "./SupervisorMode";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

export function EnginePanel(p: { repo: string; data: EngineStatus | null; runs: RunRow[] | null; a: Act; openAgent?: (agentId: string) => void; onSettings(): void }) {
  const { c } = useUi();
  const tick = useRpc(engineTickNow);
  const pause = useRpc(providerPause);
  const start = useRpc(supervisorStart);
  const setSupMode = useRpc(supervisorMode);
  const [setup, setSetup] = useState(false);
  const [menu, setMenu] = useState<"closed" | "menu" | "no-new" | "drain" | "stop" | "resume">("closed");
  const [reason, setReason] = useState("");
  const [autoResumeOnQuota, setAutoResumeOnQuota] = useState(true);
  const [dropped, setDropped] = useState<Record<string, boolean>>({});
  const now = useNow(1000);
  if (!p.data) return <Skeleton h={72} r={radius.panel} />;
  const h = engineHeader(p.data, now);
  const s = ENGINE[h.state];
  const prof = p.data.panel?.profile;
  const agentId = p.data.panel?.supervisor?.agentId;
  const openSupervisorId = agentId || p.data.panel?.supervisor?.previousAgentId;
  const busy = p.a.busy;
  const allPause = p.data.pauses.find((e) => !e.provider && !e.expired) ?? null;
  const stoppedRuns = allPause?.stopped ?? [];
  const runsLoading = p.runs === null;
  const liveRuns = (p.runs ?? []).filter(canCancel);
  const liveCount = runsLoading ? p.data.counts.runs : liveRuns.length;
  const isOffOrDraining = Boolean(allPause);
  const canControl = h.state === "running" || h.state === "quota" || h.state === "paused" || h.state === "supervisor-missing" || isOffOrDraining;
  const openControl = () => {
    setReason("");
    setAutoResumeOnQuota(true);
    setDropped({});
    setMenu("menu");
  };
  const closeControl = () => {
    setMenu("closed");
    setReason("");
    setAutoResumeOnQuota(true);
    setDropped({});
  };
  const actions: ReactNode[] = [];
  if (canControl) {
    const label = h.state === "no-new" ? "No new work" : h.state === "draining" ? "Draining" : isOffOrDraining ? "Resume" : "Turn off";
    actions.push(
      <Btn key="engine-ctl" kind="secondary" iconRight="ChevronDown" label={label} a11y="Engine on/off menu" expanded={menu !== "closed"} disabled={!!busy} onPress={openControl} />,
    );
  }
  if (h.state === "error") actions.push(<Btn key="retry" kind="secondary" label="Retry now" a11y="Tick the engine now" disabled={!!busy} onPress={() => void p.a.act("tick", () => tick({ repo: p.repo }))} />);
  if (h.state === "supervisor-missing") actions.push(<Btn key="start" kind="accent" label="Start supervisor" a11y="Start the supervisor agent" disabled={!!busy} onPress={() => void p.a.act("start", () => start({ repo: p.repo }))} />);
  if (h.state === "unset") actions.push(<Btn key="setup" kind="secondary" label="Set up" a11y="How to set up APM here" onPress={() => setSetup(true)} />);
  if (openSupervisorId && p.openAgent) actions.push(<Btn key="open" kind="quiet" label="Open supervisor" a11y="Open the supervisor's conversation" onPress={() => p.openAgent!(openSupervisorId)} />);
  const curMode = panelSupervisorMode(p.data.panel);
  const host =p.data.panel?.health?.host;
  const rl = p.data.panel?.health?.rateLimit;
  const rlBackoff = p.data.panel?.health?.rateLimitBackoff;
  const rlLimited = Boolean(rlBackoff?.until && Date.parse(rlBackoff.until) > now);
  const rlText = rlLimited
    ? `GitHub rate limited until ${new Date(rlBackoff!.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : rl
      ? `GitHub ${rl.remaining}/${rl.limit}${rl.identity ? ` (${rl.identity})` : ""}${rl.resetAt ? ` · resets ${new Date(rl.resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}`
      : null;
  const keptCount = stoppedRuns.filter((r) => !dropped[r.run]).length;
  const runNoNew = () => {
    const r = reason.trim() || undefined;
    void p.a.act("no-new", () => pause({ repo: p.repo, pause: true, noNew: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runDrain = () => {
    const r = reason.trim() || undefined;
    void p.a.act("drain", () => pause({ repo: p.repo, pause: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runStopNow = () => {
    const r = reason.trim() || undefined;
    void p.a.act("stop-now", () => pause({ repo: p.repo, pause: true, now: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runResume = (dropAll = false) => {
    const dropIds = dropAll ? stoppedRuns.map((r) => r.run) : stoppedRuns.filter((r) => dropped[r.run]).map((r) => r.run);
    const restartStopped = stoppedRuns.length > 0 ? !dropAll && keptCount > 0 : undefined;
    void p.a.act("resume", () => pause({ repo: p.repo, pause: false, restartStopped, dropRuns: restartStopped ? dropIds : undefined })).then((ok) => ok && closeControl());
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Engine" right={
        <View accessibilityLabel={`Engine state: ${s.word}`} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Icon name={s.icon} size={14} color={c[s.color]} />
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c[s.color] }}>{s.word}</Text>
        </View>} />
      <Group>
        <Row first icon="Info" title={<Text selectable style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{h.line}</Text>} />
        {host ? <Row icon="Server" title="Host" meta={host} /> : null}
        {rlText ? <Row icon="Github" vendor="github" title="GitHub" meta={rlText.replace(/^GitHub /, "")} metaColor={rlLimited ? c.statusDanger : undefined} /> : null}
        {prof ? (
          <Row onPress={p.onSettings} label={`Profile ${prof.name ?? "none"}, ${plural(prof.overrides, "override")}. Open the APM configuration`} icon="SlidersHorizontal" title="Profile"
            meta={`${prof.name ?? "no profile"}${prof.overrides ? ` · ${plural(prof.overrides, "override")}` : ""}`} metaColor={prof.overrides ? c.statusWarning : undefined} />
        ) : null}
        {h.state !== "unset" ? (
          <Row icon="Bot" title="Supervisor">
            <SupervisorModeSwitch mode={curMode} disabled={!!busy} onSelect={(m) => void p.a.act(`supervisor:${m}`, () => setSupMode({ repo: p.repo, mode: m }))} />
          </Row>
        ) : null}
        {p.data.panel?.supervisor?.providerReason ? (
          <Row icon="Shuffle" title="Supervisor provider" meta={`${p.data.panel.supervisor.provider ?? ""} · ${p.data.panel.supervisor.providerReason}`} />
        ) : null}
        {actions.length ? <Row><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{actions}</View></Row> : null}
      </Group>
      <Sheet title={menu === "stop" ? "Stop now (hard off)" : menu === "drain" ? "Drain (graceful off)" : menu === "no-new" ? "Finish in-flight (no new work)" : menu === "resume" ? "Resume engine" : "Engine control"} open={menu !== "closed"} onOpenChange={(o) => { if (!o) closeControl(); }} contentContainerStyle={{ gap: space[3] }}>
        {menu === "menu" ? (
          <View style={{ gap: space[2] }}>
            {!isOffOrDraining ? (
              <PickRow label="Finish in-flight (no new work)" current={false} onPress={() => setMenu("no-new")}
                detail={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>in-flight PRs finish</Text>} />
            ) : null}
            {!isOffOrDraining || allPause?.noNew ? (
              <PickRow label="Drain (graceful off)" current={false} onPress={() => setMenu("drain")}
                detail={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>live runs finish</Text>} />
            ) : null}
            {!allPause?.hard && !(isOffOrDraining && !allPause?.noNew && liveCount === 0) ? (
              <PickRow label="Stop now (hard off)" current={false} onPress={() => setMenu("stop")}
                detail={<Text style={{ fontSize: type.meta.fontSize, color: c.statusDanger }}>{liveCount ? `stops ${plural(liveCount, "run")}` : "stops engine"}</Text>} />
            ) : null}
            {isOffOrDraining ? (
              <PickRow label="Resume" current={false}
                onPress={() => (stoppedRuns.length ? setMenu("resume") : runResume(false))}
                detail={stoppedRuns.length ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{plural(stoppedRuns.length, "stopped run")}</Text> : undefined} />
            ) : null}
          </View>
        ) : null}
        {menu === "no-new" ? (
          <View style={{ gap: space[3] }}>
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
              No new issues will be picked from Ready or Backlog. In-flight issues and open PRs continue through revise, verify and land.
            </Text>
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. winding down for release)" accessibilityLabel="Finish in-flight reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="primary" label="Finish in-flight" a11y="Stop taking new work and finish in-flight" disabled={!!busy} onPress={runNoNew} />
            </View>
          </View>
        ) : null}
        {menu === "drain" ? (
          <View style={{ gap: space[3] }}>
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
              No new agents will start. {liveCount ? `${plural(liveCount, "live run")} will finish and report, and nothing their reports route to will start.` : "No live runs are active; the engine will go off immediately."}
            </Text>
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. before release)" accessibilityLabel="Drain reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="primary" label="Drain" a11y="Drain repository engine" disabled={!!busy} onPress={runDrain} />
            </View>
          </View>
        ) : null}
        {menu === "stop" ? (
          <View style={{ gap: space[3] }}>
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
              {runsLoading && liveCount > 0
                ? `Loading ${plural(liveCount, "live agent")}… Stop now is enabled once the list loads.`
                : liveCount
                  ? `Stop and archive ${plural(liveCount, "live agent")} immediately. Worktrees, branches, PRs and queued jobs are kept.`
                  : "No live agents are running. The engine will turn off and keep queued jobs."}
            </Text>
            {liveRuns.length ? (
              <Group>
                {liveRuns.map((r, i) => (
                  <Row key={r.run} first={i === 0}>
                    <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>
                      {runLabel(r.ref, r.role)}
                    </Text>
                    <Meta text={[r.run, r.provider, r.state].filter(Boolean).join(" · ")} />
                  </Row>
                ))}
              </Group>
            ) : null}
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. release freeze)" accessibilityLabel="Stop now reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="accent" label="Stop now" a11y="Confirm stop now" disabled={!!busy || (runsLoading && liveCount > 0)} onPress={runStopNow} />
            </View>
          </View>
        ) : null}
        {menu === "resume" ? (
          <View style={{ gap: space[3] }}>
            {!isOffOrDraining ? (
              <>
                <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>The engine is already running.</Text>
                <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
                  <Btn kind="secondary" label="Close" a11y="Close engine control" onPress={closeControl} />
                </View>
              </>
            ) : !stoppedRuns.length ? (
              <>
                <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No stopped runs to restart.</Text>
                <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
                  <Btn kind="primary" label="Resume" a11y="Resume engine" disabled={!!busy} onPress={() => runResume(false)} />
                </View>
              </>
            ) : (
              <>
                <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>
                  Checked runs will be queued again as continuations on their existing branches. Uncheck any run to drop it.
                </Text>
                <Group>
                  {stoppedRuns.map((r, i) => {
                    const keep = !dropped[r.run];
                    return (
                      <Row key={r.run} first={i === 0} role="checkbox" checked={keep}
                        label={`${runLabel({ issue: r.issue, pr: r.pr }, r.role)} (${keep ? "will continue" : "dropped"})`}
                        onPress={() => setDropped((cur) => ({ ...cur, [r.run]: !cur[r.run] }))}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
                          <Icon name={keep ? "CheckSquare" : "Square"} size={16} color={keep ? c.foreground : c.foregroundMuted} />
                          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: keep ? c.foreground : c.foregroundMuted }}>
                            {r.role}{r.phase ? ` (${r.phase})` : ""}{r.issue || r.pr ? ` · ${refText({ issue: r.issue, pr: r.pr }, r.role)}` : ""}
                          </Text>
                        </View>
                        <Meta text={[r.run, r.provider, keep ? "will continue" : "dropped"].filter(Boolean).join(" · ")} />
                      </Row>
                    );
                  })}
                </Group>
                <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <Btn kind="quiet" label="Drop all & resume" a11y="Resume without restarting stopped runs" disabled={!!busy} onPress={() => runResume(true)} />
                  <Btn kind="primary" label={keptCount ? `Resume & restart ${keptCount}` : "Resume"} a11y="Resume engine" disabled={!!busy} onPress={() => runResume(false)} />
                </View>
              </>
            )}
          </View>
        ) : null}
      </Sheet>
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
