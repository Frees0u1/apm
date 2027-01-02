import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import { machineProfileUse, machineProviderPause, machineQuotaSet, type MachineFeed } from "../shared/contracts";
import { providerPauses, providerTiles, type ProviderBlock, type RuntimeEntry, type Thresholds } from "../shared/panel";
import { useAct } from "./act";
import { VendorMark } from "./Agents";
import { answered, MACHINE_SCOPE, type ThresholdField } from "./answered";
import { getLanguage, useT } from "./i18n";
import { tipStore } from "./info-tip";
import { Btn, msg, PickRow, Press, Sheet, useUi } from "./kit";
import { machinePauseError, machineProfileError, machineProfileKind, providerControl, providerIndicator, type Indicator, type IndicatorTone } from "./engine-text";
import { useBoardTimeZone } from "./language";
import { useAnimatedValue } from "./motion";
import { Title } from "./panel-kit";
import { QuotaMeters } from "./QuotaMeters";
import { AutoSwitch, FlipCard, focusOn, ThresholdBack, ThresholdButtons, type SaveState, type Values } from "./QuotaThresholds";
import { autoSwitchColors, changedValues } from "./thresholds";
import { edgeOn, isDarkSurface } from "./tint";
import { TABULAR, optical, radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";
import { vendorOf } from "./vendor-icons";

const useNativeDriver = Platform.OS !== "web";
// The client is typed without the DOM lib, so the web document is reached through globalThis.
type WebEvent = { key?: string; target?: unknown };
const webDoc = (globalThis as { document?: { addEventListener(type: string, fn: (e: WebEvent) => void): void; removeEventListener(type: string, fn: (e: WebEvent) => void): void } }).document;

// The state mark (docs/design.md 15.2): an 8 px dot in the state colour (a 2 px ring when hollow), and a 3/4 arc in the same
// colour that turns around it while runs run on the provider. Reduced motion stops the arc.
function StateMark({ color, hollow, turning }: { color: string; hollow: boolean; turning: boolean }) {
  const { reduceMotion } = useUi();
  const turn = useAnimatedValue(0);
  useEffect(() => {
    if (!turning || reduceMotion) { turn.stopAnimation(); turn.setValue(0); return; }
    turn.setValue(0);
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1200, easing: Easing.linear, useNativeDriver, isInteraction: false }));
    loop.start();
    return () => loop.stop();
  }, [turning, reduceMotion, turn]);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
      {turning ? (
        <Animated.View style={{ position: "absolute", width: 16, height: 16, borderRadius: radius.pill, borderWidth: 2, borderColor: "transparent", borderTopColor: color, borderRightColor: color, borderBottomColor: color, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }} />
      ) : null}
      <View style={{ width: 8, height: 8, borderRadius: radius.pill, backgroundColor: hollow ? "transparent" : color, borderWidth: hollow ? 2 : 0, borderColor: color }} />
    </View>
  );
}

// The state colours are graphics: each one moves towards the foreground until it reads at 3:1 on the card (WCAG 1.4.11).
function toneColor(tone: IndicatorTone, c: ReturnType<typeof useUi>["c"]): string {
  const base = { green: c.statusSuccess, yellow: c.statusWarning, red: c.statusDanger, gray: autoSwitchColors(c).off }[tone];
  return edgeOn(base, c.foreground, [c.surface1]);
}

// The tooltip of 15.3 keeps one dark surface in both themes.
const TIP_INK = "#fafafa";
const tipSurface = (dark: boolean) => (dark ? "#3f3f46" : "#27272a");

// The state indicator at the right of the bottom row (docs/design.md 15.2, 15.3, 15.6), and its tooltip inside the card. A press
// opens and closes the tooltip; Escape and a press outside close it. On web a mouse hover opens it, and it closes when the pointer
// leaves, unless a press holds it open. One tooltip on the page is open at a time (the InfoTip store).
function StateIndicator({ ind, width }: { ind: Indicator; width: number }) {
  const { c, touch, reduceMotion } = useUi();
  const tipId = `state-${useId()}`;
  const open = useSyncExternalStore(tipStore.subscribe, tipStore.current, tipStore.current) === tipId;
  const held = useRef(false);
  const box = useRef<unknown>(null);
  const k = useAnimatedValue(0);
  const close = () => { held.current = false; tipStore.close(tipId); };
  const closeRef = useLatest(close);
  useEffect(() => () => { tipStore.close(tipId); }, [tipId]);
  useEffect(() => {
    if (!open || Platform.OS !== "web" || !webDoc) return;
    const onKey = (e: { key?: string }) => { if (e.key === "Escape") closeRef.current(); };
    const onDown = (e: { target?: unknown }) => { if (!(box.current as WebNode | null)?.contains?.(e.target)) closeRef.current(); };
    webDoc.addEventListener("keydown", onKey);
    webDoc.addEventListener("pointerdown", onDown);
    return () => { webDoc.removeEventListener("keydown", onKey); webDoc.removeEventListener("pointerdown", onDown); };
  }, [open, closeRef]);
  // Opacity and a 2 px rise: 120 ms ease-out in, 80 ms ease-in out (15.5); at once under reduced motion. The tooltip stays
  // mounted, so the close can play: closed, it takes no press and is hidden from assistive technology (the label says it all).
  useEffect(() => {
    if (reduceMotion) { k.setValue(open ? 1 : 0); return; }
    const anim = Animated.timing(k, { toValue: open ? 1 : 0, duration: open ? 120 : 80, easing: open ? Easing.out(Easing.quad) : Easing.in(Easing.quad), useNativeDriver });
    anim.start();
    return () => anim.stop();
  }, [open, reduceMotion, k]);
  const color = toneColor(ind.tone, c);
  const surface = tipSurface(isDarkSurface(c.surface0));
  const describedBy: Record<string, string> = Platform.OS === "web" ? { "aria-describedby": tipId } : {};
  // The tooltip sits right above the indicator, right-aligned to it, at most as wide as the bottom row (`width`).
  return (
    <View ref={(el) => { box.current = el; }} style={{ marginLeft: "auto" }}>
      {/* On touch, the press target grows to 44 px with a negative margin, so the row keeps its height (react-native-web ignores hitSlop). */}
      <Press accessibilityRole="button" accessibilityLabel={ind.a11y} aria-expanded={open} accessibilityState={{ expanded: open }} {...describedBy} hover={false}
        onHoverIn={() => { if (!open) tipStore.open(tipId); }}
        onHoverOut={() => { if (!held.current) tipStore.close(tipId); }}
        onPress={() => {
          if (open && held.current) return close();
          held.current = true;
          tipStore.open(tipId);
        }}
        style={{ minHeight: touch ? 44 : 28, minWidth: 28, marginVertical: touch ? -space[2] : 0, flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: space[1], paddingHorizontal: optical, borderRadius: radius.control }}>
        <StateMark color={color} hollow={ind.hollow} turning={ind.turning} />
        {ind.count > 0 ? <Text style={{ ...type.caption, color: c.foreground, fontVariant: TABULAR }}>{ind.count}</Text> : null}
      </Press>
      <Animated.View pointerEvents="box-none" aria-hidden={!open}
        style={{ position: "absolute", right: 0, bottom: "100%", width, marginBottom: space[1], alignItems: "flex-end", opacity: k, transform: [{ translateY: k.interpolate({ inputRange: [0, 1], outputRange: [2, 0] }) }] }}>
        <View nativeID={tipId} role="tooltip" pointerEvents={open ? "auto" : "none"}
          style={{ maxWidth: "100%", paddingVertical: space[1] + optical, paddingHorizontal: space[2], borderRadius: radius.control, backgroundColor: surface }}>
          <Text style={{ ...type.meta, fontWeight: "600", color: TIP_INK }}>{ind.state}</Text>
          {ind.lines.map((line) => <Text key={line} style={{ ...type.meta, color: TIP_INK }}>{line}</Text>)}
          {/* The arrow points down at the indicator. */}
          <View style={{ position: "absolute", right: space[1] + optical, bottom: -space[1], width: 8, height: 8, backgroundColor: surface, transform: [{ rotate: "45deg" }] }} />
        </View>
      </Animated.View>
    </View>
  );
}
type WebNode = { contains?(node: unknown): boolean };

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
  const vendor = vendorOf(key);
  const plan = block.quota?.plan;
  const timeZone = useBoardTimeZone();
  const indicator = providerIndicator(block, key, now, t, { timeZone, locale: getLanguage(), guardOff: !!th && !th.enabled });
  const [flipped, setFlipped] = useState(false);
  const [rowWidth, setRowWidth] = useState(0);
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
    <View onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", rowGap: 0 }}>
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
      <StateIndicator ind={indicator} width={rowWidth} />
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
      <QuotaMeters provider={block} now={now} />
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
