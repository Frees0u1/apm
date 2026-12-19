// The engine-control sheet: a menu, then one step to turn the engine off three ways (no new work, drain, stop now) or to resume it.
// The three off steps share one form (reason, auto-resume checkbox, Back / confirm); a table holds what differs.
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { refText, runLabel, type RunRow } from "../shared/contracts";
import { menuChoices, pauseIntro, plural, resumeArgs, type AllPause, type PauseArgs, type PauseStep, type StoppedRun } from "./engine-text";
import { Btn, PickRow, Sheet, useUi } from "./kit";
import { Group, Meta, Row } from "./panel-kit";
import { space, type } from "./tokens";

type Menu = "closed" | "menu" | PauseStep | "resume";

// The sheet's form state. Opening and closing both start it clean.
export function useControlForm() {
  const [menu, setMenu] = useState<Menu>("closed");
  const [reason, setReason] = useState("");
  const [auto, setAuto] = useState(true);
  const [dropped, setDropped] = useState<Record<string, boolean>>({});
  const reset = (to: Menu) => { setMenu(to); setReason(""); setAuto(true); setDropped({}); };
  return { menu, setMenu, reason, setReason, auto, setAuto, dropped, setDropped, open: () => reset("menu"), close: () => reset("closed") };
}
export type ControlForm = ReturnType<typeof useControlForm>;

const PAUSE_STEPS: Record<PauseStep, { title: string; placeholder: string; reasonLabel: string; key: string; flags: Partial<PauseArgs>; confirm: string; a11y: string; kind: "primary" | "accent" }> = {
  "no-new": { title: "Finish in-flight (no new work)", placeholder: "Reason (optional, e.g. winding down for release)", reasonLabel: "Finish in-flight reason", key: "no-new", flags: { noNew: true }, confirm: "Finish in-flight", a11y: "Stop taking new work and finish in-flight", kind: "primary" },
  drain: { title: "Drain (graceful off)", placeholder: "Reason (optional, e.g. before release)", reasonLabel: "Drain reason", key: "drain", flags: {}, confirm: "Drain", a11y: "Drain repository engine", kind: "primary" },
  stop: { title: "Stop now (hard off)", placeholder: "Reason (optional, e.g. release freeze)", reasonLabel: "Stop now reason", key: "stop-now", flags: { now: true }, confirm: "Stop now", a11y: "Confirm stop now", kind: "accent" },
};
const SHEET_TITLES: Record<Menu, string> = {
  closed: "Engine control", menu: "Engine control", "no-new": PAUSE_STEPS["no-new"].title, drain: PAUSE_STEPS.drain.title, stop: PAUSE_STEPS.stop.title, resume: "Resume engine",
};

type Props = {
  form: ControlForm; busy: boolean; allPause: AllPause; stoppedRuns: StoppedRun[]; liveRuns: RunRow[]; runsLoading: boolean; liveCount: number;
  onPause(args: PauseArgs, key: string): Promise<boolean>;
};

export function EngineControlSheet(p: Props) {
  const { form } = p;
  const step = form.menu;
  const resume = (dropAll: boolean) => void p.onPause(resumeArgs(p.stoppedRuns, form.dropped, dropAll), "resume").then((ok) => ok && form.close());
  return (
    <Sheet title={SHEET_TITLES[step]} open={step !== "closed"} onOpenChange={(o) => { if (!o) form.close(); }} contentContainerStyle={{ gap: space[3] }}>
      {step === "menu" ? <MenuStep {...p} onResume={() => (p.stoppedRuns.length ? form.setMenu("resume") : resume(false))} /> : null}
      {step === "no-new" || step === "drain" || step === "stop" ? <PausePanel {...p} step={step} /> : null}
      {step === "resume" ? <ResumeStep {...p} onResume={resume} /> : null}
    </Sheet>
  );
}

function MenuStep(p: Props & { onResume(): void }) {
  const { c } = useUi();
  const go = p.form.setMenu;
  const ok = menuChoices(p.allPause, p.liveCount);
  const hint = (text: string, color = c.foregroundMuted) => <Text style={{ fontSize: type.meta.fontSize, color }}>{text}</Text>;
  return (
    <View style={{ gap: space[2] }}>
      {ok.noNew ? <PickRow label={PAUSE_STEPS["no-new"].title} current={false} onPress={() => go("no-new")} detail={hint("in-flight PRs finish")} /> : null}
      {ok.drain ? <PickRow label={PAUSE_STEPS.drain.title} current={false} onPress={() => go("drain")} detail={hint("live runs finish")} /> : null}
      {ok.stop ? <PickRow label={PAUSE_STEPS.stop.title} current={false} onPress={() => go("stop")} detail={hint(p.liveCount ? `stops ${plural(p.liveCount, "run")}` : "stops engine", c.statusDanger)} /> : null}
      {ok.resume ? <PickRow label="Resume" current={false} onPress={p.onResume} detail={p.stoppedRuns.length ? hint(plural(p.stoppedRuns.length, "stopped run")) : undefined} /> : null}
    </View>
  );
}

function PausePanel(p: Props & { step: PauseStep }) {
  const { c } = useUi();
  const { form } = p;
  const cfg = PAUSE_STEPS[p.step];
  const blocked = p.step === "stop" && p.runsLoading && p.liveCount > 0;
  const confirm = () => {
    const args = { pause: true, ...cfg.flags, autoResumeOnQuota: form.auto, reason: form.reason.trim() || undefined };
    void p.onPause(args, cfg.key).then((ok) => ok && form.close());
  };
  return (
    <View style={{ gap: space[3] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{pauseIntro(p.step, p.liveCount, p.runsLoading)}</Text>
      {p.step === "stop" && p.liveRuns.length ? (
        <Group>
          {p.liveRuns.map((r, i) => (
            <Row key={r.run} first={i === 0}>
              <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{runLabel(r.ref, r.role)}</Text>
              <Meta text={[r.run, r.provider, r.state].filter(Boolean).join(" · ")} />
            </Row>
          ))}
        </Group>
      ) : null}
      <TextInput defaultValue={form.reason} onChangeText={form.setReason} placeholder={cfg.placeholder} accessibilityLabel={cfg.reasonLabel} />
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: form.auto }} onPress={() => form.setAuto((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name={form.auto ? "SquareCheck" : "Square"} size={16} color={form.auto ? c.accent : c.foregroundMuted} />
        <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Resume automatically when quota recovers</Text>
      </Pressable>
      <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
        <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => form.setMenu("menu")} />
        <Btn kind={cfg.kind} label={cfg.confirm} a11y={cfg.a11y} disabled={p.busy || blocked} onPress={confirm} />
      </View>
    </View>
  );
}

function ResumeStep(p: Props & { onResume(dropAll: boolean): void }) {
  const { c } = useUi();
  const { form } = p;
  const kept = p.stoppedRuns.filter((r) => !form.dropped[r.run]).length;
  const note = (text: string, color: string) => <Text style={{ fontSize: type.body.fontSize, color }}>{text}</Text>;
  const end = { flexDirection: "row", gap: space[2], justifyContent: "flex-end" } as const;
  if (!p.allPause) {
    return (
      <View style={{ gap: space[3] }}>
        {note("The engine is already running.", c.foregroundMuted)}
        <View style={end}><Btn kind="secondary" label="Close" a11y="Close engine control" onPress={form.close} /></View>
      </View>
    );
  }
  if (!p.stoppedRuns.length) {
    return (
      <View style={{ gap: space[3] }}>
        {note("No stopped runs to restart.", c.foregroundMuted)}
        <View style={end}><Btn kind="primary" label="Resume" a11y="Resume engine" disabled={p.busy} onPress={() => p.onResume(false)} /></View>
      </View>
    );
  }
  return (
    <View style={{ gap: space[3] }}>
      {note("Checked runs will be queued again as continuations on their existing branches. Uncheck any run to drop it.", c.foreground)}
      <Group>
        {p.stoppedRuns.map((r, i) => <StoppedRow key={r.run} run={r} first={i === 0} keep={!form.dropped[r.run]} onToggle={() => form.setDropped((cur) => ({ ...cur, [r.run]: !cur[r.run] }))} />)}
      </Group>
      <View style={{ ...end, flexWrap: "wrap" }}>
        <Btn kind="quiet" label="Drop all & resume" a11y="Resume without restarting stopped runs" disabled={p.busy} onPress={() => p.onResume(true)} />
        <Btn kind="primary" label={kept ? `Resume & restart ${kept}` : "Resume"} a11y="Resume engine" disabled={p.busy} onPress={() => p.onResume(false)} />
      </View>
    </View>
  );
}

function StoppedRow({ run: r, first, keep, onToggle }: { run: StoppedRun; first: boolean; keep: boolean; onToggle(): void }) {
  const { c } = useUi();
  const word = keep ? "will continue" : "dropped";
  return (
    <Row first={first} role="checkbox" checked={keep} label={`${runLabel({ issue: r.issue, pr: r.pr }, r.role)} (${word})`} onPress={onToggle}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name={keep ? "CheckSquare" : "Square"} size={16} color={keep ? c.foreground : c.foregroundMuted} />
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: keep ? c.foreground : c.foregroundMuted }}>
          {r.role}{r.phase ? ` (${r.phase})` : ""}{r.issue || r.pr ? ` · ${refText({ issue: r.issue, pr: r.pr }, r.role)}` : ""}
        </Text>
      </View>
      <Meta text={[r.run, r.provider, word].filter(Boolean).join(" · ")} />
    </Row>
  );
}
