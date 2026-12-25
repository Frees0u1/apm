// The engine-control sheet: a menu, then one step to turn the engine off three ways (no new work, drain, stop now) or to resume it.
// The three off steps share one form (reason, auto-resume checkbox, Back / confirm); a table holds what differs.
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { refText, runLabel, type RunRow } from "../shared/contracts";
import { menuChoices, pauseIntro, resumeArgs, type AllPause, type PauseArgs, type PauseStep, type StoppedRun } from "./engine-text";
import { useT, type MessageKey } from "./i18n";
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

const PAUSE_STEPS: Record<PauseStep, { titleKey: MessageKey; placeholderKey: MessageKey; reasonLabelKey: MessageKey; key: string; flags: Partial<PauseArgs>; confirmKey: MessageKey; a11yKey: MessageKey; kind: "primary" | "accent" }> = {
  "no-new": { titleKey: "engine.control.noNew", placeholderKey: "engine.control.reasonPlaceholder", reasonLabelKey: "engine.control.noNewReasonA11y", key: "no-new", flags: { noNew: true }, confirmKey: "engine.control.noNew", a11yKey: "engine.control.noNewA11y", kind: "primary" },
  drain: { titleKey: "engine.control.drain", placeholderKey: "engine.control.reasonPlaceholder", reasonLabelKey: "engine.control.drainReasonA11y", key: "drain", flags: {}, confirmKey: "engine.control.drain", a11yKey: "engine.control.drainA11y", kind: "primary" },
  stop: { titleKey: "engine.control.stopNow", placeholderKey: "engine.control.reasonPlaceholder", reasonLabelKey: "engine.control.stopReasonA11y", key: "stop-now", flags: { now: true }, confirmKey: "engine.control.stopNow", a11yKey: "engine.control.stopA11y", kind: "accent" },
};
const SHEET_TITLES: Record<Menu, MessageKey> = {
  closed: "engine.control.title", menu: "engine.control.title", "no-new": PAUSE_STEPS["no-new"].titleKey, drain: PAUSE_STEPS.drain.titleKey, stop: PAUSE_STEPS.stop.titleKey, resume: "engine.control.resumeTitle",
};

type Props = {
  form: ControlForm; busy: boolean; allPause: AllPause; stoppedRuns: StoppedRun[]; liveRuns: RunRow[]; runsLoading: boolean; liveCount: number;
  onPause(args: PauseArgs, key: string): Promise<boolean>;
};

export function EngineControlSheet(p: Props) {
  const t = useT();
  const { form } = p;
  const step = form.menu;
  const resume = (dropAll: boolean) => void p.onPause(resumeArgs(p.stoppedRuns, form.dropped, dropAll), "resume").then((ok) => ok && form.close());
  return (
    <Sheet title={t(SHEET_TITLES[step])} open={step !== "closed"} onOpenChange={(o) => { if (!o) form.close(); }} contentContainerStyle={{ gap: space[3] }}>
      {step === "menu" ? <MenuStep {...p} onResume={() => (p.stoppedRuns.length ? form.setMenu("resume") : resume(false))} /> : null}
      {step === "no-new" || step === "drain" || step === "stop" ? <PausePanel {...p} step={step} /> : null}
      {step === "resume" ? <ResumeStep {...p} onResume={resume} /> : null}
    </Sheet>
  );
}

function MenuStep(p: Props & { onResume(): void }) {
  const { c } = useUi();
  const t = useT();
  const go = p.form.setMenu;
  const ok = menuChoices(p.allPause, p.liveCount);
  const hint = (text: string, color = c.foregroundMuted) => <Text style={{ fontSize: type.meta.fontSize, color }}>{text}</Text>;
  return (
    <View style={{ gap: space[2] }}>
      {ok.noNew ? <PickRow label={t(PAUSE_STEPS["no-new"].titleKey)} current={false} onPress={() => go("no-new")} detail={hint(t("engine.control.noNewHint"))} /> : null}
      {ok.drain ? <PickRow label={t(PAUSE_STEPS.drain.titleKey)} current={false} onPress={() => go("drain")} detail={hint(t("engine.control.drainHint"))} /> : null}
      {ok.stop ? <PickRow label={t(PAUSE_STEPS.stop.titleKey)} current={false} onPress={() => go("stop")} detail={hint(p.liveCount ? t("engine.control.stopRunsHint", { count: p.liveCount }) : t("engine.control.stopEngineHint"), c.statusDanger)} /> : null}
      {ok.resume ? <PickRow label={t("common.resume")} current={false} onPress={p.onResume} detail={p.stoppedRuns.length ? hint(t("engine.control.stoppedRunsHint", { count: p.stoppedRuns.length })) : undefined} /> : null}
    </View>
  );
}

function PausePanel(p: Props & { step: PauseStep }) {
  const { c } = useUi();
  const t = useT();
  const { form } = p;
  const cfg = PAUSE_STEPS[p.step];
  const blocked = p.step === "stop" && p.runsLoading && p.liveCount > 0;
  const confirm = () => {
    const args = { pause: true, ...cfg.flags, autoResumeOnQuota: form.auto, reason: form.reason.trim() || undefined };
    void p.onPause(args, cfg.key).then((ok) => ok && form.close());
  };
  return (
    <View style={{ gap: space[3] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{pauseIntro(p.step, p.liveCount, p.runsLoading, t)}</Text>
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
      <TextInput defaultValue={form.reason} onChangeText={form.setReason} placeholder={t(cfg.placeholderKey)} accessibilityLabel={t(cfg.reasonLabelKey)} />
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: form.auto }} onPress={() => form.setAuto((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name={form.auto ? "SquareCheck" : "Square"} size={16} color={form.auto ? c.accent : c.foregroundMuted} />
        <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("engine.control.autoResume")}</Text>
      </Pressable>
      <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end" }}>
        <Btn kind="quiet" label={t("common.back")} a11y={t("engine.control.backA11y")} onPress={() => form.setMenu("menu")} />
        <Btn kind={cfg.kind} label={t(cfg.confirmKey)} a11y={t(cfg.a11yKey)} disabled={p.busy || blocked} onPress={confirm} />
      </View>
    </View>
  );
}

function ResumeStep(p: Props & { onResume(dropAll: boolean): void }) {
  const { c } = useUi();
  const t = useT();
  const { form } = p;
  const kept = p.stoppedRuns.filter((r) => !form.dropped[r.run]).length;
  const note = (text: string, color: string) => <Text style={{ fontSize: type.body.fontSize, color }}>{text}</Text>;
  const end = { flexDirection: "row", gap: space[2], justifyContent: "flex-end" } as const;
  if (!p.allPause) {
    return (
      <View style={{ gap: space[3] }}>
        {note(t("engine.control.alreadyRunning"), c.foregroundMuted)}
        <View style={end}><Btn kind="secondary" label={t("common.close")} a11y={t("engine.control.closeA11y")} onPress={form.close} /></View>
      </View>
    );
  }
  if (!p.stoppedRuns.length) {
    return (
      <View style={{ gap: space[3] }}>
        {note(t("engine.control.noStoppedRuns"), c.foregroundMuted)}
        <View style={end}><Btn kind="primary" label={t("common.resume")} a11y={t("engine.control.resumeA11y")} disabled={p.busy} onPress={() => p.onResume(false)} /></View>
      </View>
    );
  }
  return (
    <View style={{ gap: space[3] }}>
      {note(t("engine.control.restartTheseRuns"), c.foreground)}
      <Group>
        {p.stoppedRuns.map((r, i) => <StoppedRow key={r.run} run={r} first={i === 0} keep={!form.dropped[r.run]} onToggle={() => form.setDropped((cur) => ({ ...cur, [r.run]: !cur[r.run] }))} />)}
      </Group>
      <View style={{ ...end, flexWrap: "wrap" }}>
        <Btn kind="quiet" label={t("engine.control.dropAllResume")} a11y={t("engine.control.dropAllResumeA11y")} disabled={p.busy} onPress={() => p.onResume(true)} />
        <Btn kind="primary" label={kept ? t("engine.control.resumeRestartCount", { count: kept }) : t("common.resume")} a11y={t("engine.control.resumeA11y")} disabled={p.busy} onPress={() => p.onResume(false)} />
      </View>
    </View>
  );
}

function StoppedRow({ run: r, first, keep, onToggle }: { run: StoppedRun; first: boolean; keep: boolean; onToggle(): void }) {
  const { c } = useUi();
  const t = useT();
  const word = t(keep ? "engine.control.willContinue" : "engine.control.dropped");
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
