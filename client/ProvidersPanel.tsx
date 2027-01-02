import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import { machineProfileUse, machineProviderPause, machineQuotaSet, type MachineFeed } from "../shared/contracts";
import { providerPauses, providerTiles, type ProviderBlock, type RuntimeEntry, type Thresholds } from "../shared/panel";
import { useAct } from "./act";
import { VendorMark } from "./Agents";
import { answered, MACHINE_SCOPE, type ThresholdField } from "./answered";
import { useT } from "./i18n";
import { Btn, msg, PickRow, Press, Sheet, useUi } from "./kit";
import { machinePauseError, machineProfileError, machineProfileKind, providerControl, runningIndicatorLabel } from "./engine-text";
import { useAnimatedValue } from "./motion";
import { Title } from "./panel-kit";
import { QuotaMeters } from "./QuotaMeters";
import { AutoSwitch, FlipCard, focusOn, ThresholdBack, ThresholdButtons, type SaveState, type Values } from "./QuotaThresholds";
import { changedValues } from "./thresholds";
import { TABULAR, optical, radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";
import { vendorOf } from "./vendor-icons";

const useNativeDriver = Platform.OS !== "web";
// The client is typed without the DOM lib, so the web document is reached through globalThis.
const webDoc = (globalThis as { document?: { addEventListener(type: string, fn: (e: { key?: string }) => void): void; removeEventListener(type: string, fn: (e: { key?: string }) => void): void } }).document;

// The running mark: an accent arc turns around a still accent dot. Reduced motion stops the arc.
function RunningMark({ color }: { color: string }) {
  const { reduceMotion } = useUi();
  const turn = useAnimatedValue(0);
  useEffect(() => {
    if (reduceMotion) { turn.stopAnimation(); turn.setValue(0); return; }
    turn.setValue(0);
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1200, easing: Easing.linear, useNativeDriver, isInteraction: false }));
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, turn]);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={{ position: "absolute", width: 16, height: 16, borderRadius: radius.pill, borderWidth: 2, borderColor: "transparent", borderTopColor: color, borderRightColor: color, borderBottomColor: color, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }} />
      <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: color }} />
    </View>
  );
}

type Mode = "auto" | "off";

// One provider card: the name, the Auto switch, the dials, the thresholds and the running indicator on the front, and
// the threshold sliders on the back (docs/design.md 14). th null: an older engine or no entry for this key, no thresholds.
function ProviderCard({ tileKey: key, block, th, legacy, basePause, busy, now, onMode }: {
  tileKey: string; block: ProviderBlock; th: Thresholds | null; legacy: boolean; basePause: RuntimeEntry | undefined; busy: boolean; now: number;
  onMode(mode: Mode, target: string, lift: string[]): void;
}) {
  const { c, compact } = useUi();
  const t = useT();
  const quotaSet = useRpc(machineQuotaSet);
  const control = providerControl(block, key, t, basePause);
  const inherited = control.target !== key;
  const vendor = vendorOf(key);
  const plan = block.quota?.plan;
  const runningCount = block.running.length;
  const runningLabel = runningIndicatorLabel(runningCount, t);
  const [flipped, setFlipped] = useState(false);
  const [opener, setOpener] = useState<ThresholdField>("pausePercent");
  const [draft, setDraft] = useState<Values | null>(null);
  const [state, setState] = useState<SaveState>("edit");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<ThresholdField[]>([]);
  // The elements that focus moves between (14.7): the threshold buttons on the front and the sliders on the back.
  const [buttonRefs] = useState<Record<ThresholdField, unknown>>(() => ({ pausePercent: null, weeklyAskPercent: null }));
  const [sliderRefs] = useState<Record<ThresholdField, unknown>>(() => ({ pausePercent: null, weeklyAskPercent: null }));
  const values: Values | null = th ? {
    pausePercent: answered.thresholdValue(MACHINE_SCOPE, key, "pausePercent", th.pausePercent),
    weeklyAskPercent: answered.thresholdValue(MACHINE_SCOPE, key, "weeklyAskPercent", th.weeklyAskPercent),
  } : null;
  const saving = state === "saving";
  const close = () => { if (!saving) setFlipped(false); };
  // Escape (web) flips back with no write; while a save runs it does nothing, as Cancel does nothing.
  const closeRef = useLatest(close);
  useEffect(() => {
    if (!flipped || Platform.OS !== "web" || !webDoc) return;
    const onKey = (e: { key?: string }) => { if (e.key === "Escape") closeRef.current(); };
    webDoc.addEventListener("keydown", onKey);
    return () => webDoc.removeEventListener("keydown", onKey);
  }, [flipped, closeRef]);
  const done = async () => {
    if (!draft || !values) return;
    const changes = changedValues(draft, values);
    const fields = Object.keys(changes) as ThresholdField[];
    if (!fields.length) return setFlipped(false);
    setState("saving");
    try {
      await quotaSet({ provider: key, ...changes });
      for (const f of fields) answered.threshold(MACHINE_SCOPE, key, f, changes[f]!);
      setSaved(fields);
      setState("edit");
      setFlipped(false);
    } catch (e) {
      setError(msg(e));
      setState("failed");
    }
  };
  const row = (hidden: boolean) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", rowGap: 0 }}>
      {th && values ? (
        <ThresholdButtons cardKey={key} th={th} values={values} expanded={flipped} hidden={hidden} saved={saved} buttonRefs={buttonRefs}
          onSavedGone={() => setSaved([])} onOpen={(field) => {
            setOpener(field);
            setDraft(values);
            setState("edit");
            setError(null);
            setFlipped(true);
          }} />
      ) : null}
      {runningLabel ? (
        <View accessible accessibilityLabel={runningLabel} style={{ marginLeft: "auto", minHeight: 28, flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: space[1] }}>
          <RunningMark color={c.accent} />
          <Text style={{ ...type.caption, color: c.foregroundMuted, fontVariant: TABULAR }}>{runningCount}</Text>
        </View>
      ) : null}
    </View>
  );
  const front = (
    <View style={{ flexGrow: 1, paddingHorizontal: space[2], paddingBottom: space[2], gap: space[1], backgroundColor: c.surface1, borderRadius: radius.panel }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[1], minHeight: 44 }}>
        <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], maxWidth: "100%" }}>
            {vendor ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"><VendorMark vendor={vendor} size={14} /></View> : null}
            <Text style={{ ...type.title, fontWeight: "600", color: c.foreground, flexShrink: 1 }}>{key}</Text>
          </View>
          {plan ? (
            <Text numberOfLines={1} style={{ ...type.caption, maxWidth: "100%", paddingHorizontal: space[1], paddingVertical: optical, borderRadius: radius.pill, backgroundColor: c.surface2, color: c.foregroundMuted }}>{plan}</Text>
          ) : null}
        </View>
        {/* On runs Auto (lifts the person's pause, also the base pause a pool tile inherits); off pauses this tile's own provider. */}
        <AutoSwitch on={control.mode === "auto"} label={t("engine.providers.autoSwitchA11y", { key })} disabled={busy}
          hint={control.mode === "auto" ? control.offLabel : control.autoLabel}
          onPress={() => (control.mode === "auto" ? onMode("off", key, []) : onMode("auto", control.target, control.lift))} />
      </View>
      <QuotaMeters provider={block} now={now} inheritedTarget={inherited ? control.target : undefined} note={th && !th.enabled ? t("engine.thresholds.noAutoPause") : undefined} />
      {row(flipped)}
    </View>
  );
  const back = th && values && draft ? (
    <ThresholdBack cardKey={key} th={th} saved={values} draft={draft} state={state} error={error} legacy={legacy}
      onDraft={(field, v) => setDraft((d) => (d ? { ...d, [field]: v } : d))}
      onCancel={close} onDone={() => void done()} sliderRefs={sliderRefs} />
  ) : null;
  return (
    <FlipCard flipped={flipped} front={front} back={back} onTurned={(on) => focusOn(on ? sliderRefs[opener] : buttonRefs[opener])}
      style={{ flexBasis: compact ? 168 : 208, flexGrow: compact ? 1 : 0, flexShrink: 1, maxWidth: compact ? 179 : "100%" }} />
  );
}

// `repo` and `onRunSettings` add a link to Settings › This machine › Run settings at the selected repository's profile. The
// active-profile sheet below stays: it sets `profiles.default`, which is another profile than a repository may run.
export function ProvidersPanel({ feed, repo, onRunSettings }: { feed: MachineFeed; repo?: string; onRunSettings?(): void }) {
  const { c } = useUi();
  const t = useT();
  const toast = useToast();
  const a = useAct(toast);
  const pause = useRpc(machineProviderPause);
  const profileUse = useRpc(machineProfileUse);
  const now = useNow();
  const live = useMemo(() => providerPauses(feed.providers, null), [feed]);
  useSyncExternalStore(answered.subscribe, answered.version);
  useEffect(() => {
    answered.settlePauses(MACHINE_SCOPE, live);
  }, [live]);
  useEffect(() => {
    answered.settleThresholds(MACHINE_SCOPE, new Map(feed.providers.flatMap((p) => Object.entries(p.thresholds ?? {}))));
  }, [feed]);
  const [picking, setPicking] = useState(false);

  const profile = feed.profile.default;
  const profiles = feed.profile.profiles;
  const tiles = providerTiles(feed.providers, live, (name) =>
    answered.overlayProvider(MACHINE_SCOPE, { name, pause: live.get(name) ?? null }).pause);
  return (
    <View style={{ marginTop: space[3], gap: space[2] }}>
      <Title text={t("engine.providers.title")} count={String(tiles.length)} beside={machineProfileKind(profiles) === "text" ? (
        <Text style={{ ...type.body, color: c.foregroundMuted }}>{profile ?? t("engine.providers.noActiveProfile")}</Text>
      ) : (
        <Press accessibilityRole="button" accessibilityLabel={t("engine.providers.profileLinkA11y", { profile: profile ?? t("engine.providers.noActiveProfile") })}
          accessibilityState={{ disabled: !!a.busy }} disabled={!!a.busy}
          onPress={() => setPicking(true)} style={{ flexShrink: 1, minHeight: 44, justifyContent: "center", paddingHorizontal: space[1] }}>
          <Text numberOfLines={1} style={{ ...type.body, color: c.accent, textDecorationLine: "underline" }}>{profile ?? t("engine.providers.noActiveProfile")}</Text>
        </Press>
      )} />
      {repo && onRunSettings ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Btn kind="quiet" icon="Settings" label={t("engine.providers.runSettings")} a11y={t("engine.providers.runSettingsA11y", { repo })} onPress={onRunSettings} />
        </View>
      ) : null}
      {tiles.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {tiles.map(({ key, block, thresholds }) => (
            <ProviderCard key={key} tileKey={key} block={block} th={thresholds} legacy={feed.profile.legacy} basePause={live.get(key.split(":")[0])}
              busy={!!a.busy} now={now} onMode={(mode, target, lift) => {
                // Auto lifts every pause the tile shows: its own, and the base's when both hold one.
                const ids = (mode === "off" ? [target] : lift).map((k) => answered.pause(MACHINE_SCOPE, k, mode === "off"));
                void a.act(`p:${target}`, async () => {
                  const r = await pause({ provider: target, pause: mode === "off", mode });
                  const err = machinePauseError(r, t);
                  if (err) throw err;
                  return {};
                }, undefined, () => ids.forEach((id) => answered.drop(id)));
              }} />
          ))}
        </View>
      ) : <Text style={{ ...type.body, color: c.foregroundMuted }}>{t("engine.providers.empty")}</Text>}
      <Sheet title={t("engine.providers.title")} open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {profiles.map((name) => (
          <PickRow key={name} label={name} current={name === profile}
            a11y={t("engine.providers.profilePickA11y", { name })} disabled={!!a.busy}
            onPress={() => {
              setPicking(false);
              if (name === profile) return;
              void a.act(`profile:${name}`, async () => {
                const r = await profileUse({ name });
                const err = machineProfileError(feed.profile.legacy, r);
                if (err) throw err;
                return { message: r.message };
              });
            }} />
        ))}
      </Sheet>
    </View>
  );
}
