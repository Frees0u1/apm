// The APM configuration page (docs/design.md 9.4): the profile, the overrides, the effective config grouped with a source badge per
// value, the sticky save footer and its confirm dialog, and the override dialog. Writes go to a local profile or the runtime layer, never to a committed file.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { permissionsKey, writeRefreshKeys } from "./settings-layout";
import { useConfigReads } from "./settings-reads";
import { createElement, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollFocus } from "./scroll-focus";
import { createRequestGuard } from "./requestGuard";
import { Platform, Pressable, Text, View } from "react-native";
import {
  canStepDown, capacityRows, changeErrors, CONFIG_GROUPS, configExplain, configRows, grantRevoke, OVERRIDE_FOR, overrideAdd, overrideUntil, parseValue, permissionsGet, profileDiff, profileExport,
  profileNew, profileSave, profileUse, repoFileOf, resetLayerOf, runtimeRelease, runtimeWhat, saveFileOf, saveTargetOf, settingsSave, showValue, sourceBadge, splitSave, stepMin, stepText, stepValue, untilText, valueAt,
  type ConfigGroup, type ConfigRow, type ConfigView, type OverrideFor, type RuntimeEntry, type SaveFile, type Source,
} from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { rowLabel, showsSourceBadge } from "./setting-labels";
import { useBoardTimeZone } from "./language";
import { localDate } from "../shared/time-zone.mjs";
import { AnchoredMenu, Banner, Btn, CommandRow, IconButton, InlineError, MONO, msg, PickRow, Press, SettingGroup, SettingInput, SettingRow, Sheet, Skeleton, Switch, useUi } from "./kit";
import { createFlight, focusRowControl, parseMigrationWarning, profileChoice, needsProfile, REVOKE_CONFIRM_MS, runSaves, saveTargets, splitDottedKey, type Flight, type MigrationWarning } from "./apm-config-actions";
import { useConfirm } from "./useConfirm";
import { cssEscaper, type FocusDoc } from "./focus-opener";
import { contentWidth, optical, radius, space, type } from "./tokens";
import { useRequests } from "./Requests";
import { PermissionSettings } from "./PermissionSettings";
import { nowMs, useNow } from "./useNow";

type Edits = Record<string, unknown>;
// One write at a time per action id (apm-config-actions.ts); the component re-renders when a write starts and ends, and not after it unmounts.
function useFlight() {
  const [, bump] = useState(0);
  const mounted = useRef(true);
  const [f] = useState<Flight>(createFlight);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  return {
    busy: (id: string) => f.busy(id),
    run: (id: string, write: () => Promise<unknown>) => f.run(id, write, () => { if (mounted.current) bump((n) => n + 1); }),
  };
}
const focusDoc = () => (Platform.OS === "web" ? (globalThis as { document?: FocusDoc }).document : undefined);
// The group of repository facts: read-only here, shown in About.
export const REPOSITORY_GROUP: ConfigGroup = "From the repository";
// `CONFIG_GROUPS` (shared/) lists group IDs: the page shows the title of each from the catalog.
const GROUP_TITLE: Record<ConfigGroup, MessageKey> = {
  "Providers and policy": "settings.apm.group.providers",
  "Roles and models": "settings.apm.group.roles",
  Capacity: "settings.apm.group.capacity",
  Quota: "settings.apm.group.quota",
  Review: "settings.apm.group.review",
  Permissions: "settings.apm.group.permissions",
  "Engine and notify": "settings.apm.group.engine",
  "From the repository": "settings.apm.group.repository",
};
const PERMISSIONS_KEY = permissionsKey;
// After a write: the configuration, the rule lists and the key list (Settings › Sources, Repository and Kit) read again.
const refreshConfig = (qc: QueryClient, repo: string) => Promise.all(writeRefreshKeys(repo).map((queryKey) => qc.invalidateQueries({ queryKey })));

// The configuration page of one repository (opened from the APM view). `onDirty` reports the number of unsaved edits, which
// the screen checks before anything leaves the page; Back asks through `onBack`, which the screen guards the same way.
// It is the Run settings section of Settings (client/SettingsView.tsx). `focus` scrolls to the selected profile or to Capacity, again on each new nonce.
type FocusTo = "profile" | "capacity";
export function ApmConfigPage({ repo, focus, onDirty }: { repo: string; focus?: { nonce: number; to: FocusTo }; onDirty(n: number): void }) {
  const { c, compact } = useUi();
  const t = useT();
  // A shortcut scrolls to its part on the first real layout of that part (client/scroll-focus.ts): Settings hides this section while
  // another shows (it measures 0 then), and a cold read shows skeletons first.
  const [scroll] = useState(() => new ScrollFocus<FocusTo>());
  const laidOut = (to: FocusTo) => (e: { nativeEvent: { layout: { y: number; height: number } } }) => scroll.laid(to, e.nativeEvent.layout.y + space[2], e.nativeEvent.layout.height);
  const focusNonce = focus?.nonce;
  const focusTo = focus?.to;
  useEffect(() => {
    if (focusNonce === undefined || !focusTo) return;
    const frame = requestAnimationFrame(() => scroll.want(focusTo));
    return () => cancelAnimationFrame(frame);
  }, [focusNonce, focusTo, scroll]);
  const toast = useToast();
  const qc = useQueryClient();
  const { view: q, v: viewOf, blocked } = useConfigReads(repo, "view");
  const [edits, setEdits] = useState<Edits>({});
  const dirtyCount = Object.keys(edits).length;
  useEffect(() => { onDirty(dirtyCount); }, [dirtyCount, onDirty]);
  useEffect(() => () => onDirty(0), [onDirty]);
  // Bumped when the edits are discarded or saved, so the value fields show the saved values again.
  const [gen, setGen] = useState(0);
  const clear = () => { setEdits({}); setGen((g) => g + 1); };
  const [review, setReview] = useState(false);
  const [menu, setMenu] = useState<{ row: ConfigRow; anchor: Box } | null>(null);
  // The key being overridden and the draft value a stepper put there (undefined: the dialog starts from the current value).
  const [overriding, setOverriding] = useState<{ row: ConfigRow; initial?: unknown } | null>(null);
  const [explaining, setExplaining] = useState<string | null>(null);
  const refresh = () => refreshConfig(qc, repo);
  // No value shows from a read that the key list contradicts (a profile switch between the two reads) until both read again.
  const v = blocked ? undefined : viewOf;
  const rows = useMemo(() => (v ? configRows(v) : null), [v]);
  const pad = compact ? space[3] : space[6];
  const column = { width: "100%", maxWidth: contentWidth.panel, alignSelf: "center" } as const;
  if (q.error && !v) return <View style={{ padding: pad }}><View style={column}><Banner text={t("settings.apm.readFailed", { repo, error: msg(q.error) })} onRetry={() => void q.refetch()} /></View></View>;
  if (!v || !rows) return <View style={{ padding: pad }}><View style={{ ...column, gap: space[3] }}>{[0, 1, 2].map((i) => <Skeleton key={i} h={88} r={radius.panel} />)}</View></View>;
  const changed = Object.keys(edits);
  const targets = saveTargets(v, edits);
  // The profile keys of the draft need a selected profile; the settings keys do not.
  const noProfile = needsProfile(v, edits);
  const editKey = (r: ConfigRow, val: unknown) => setEdits((e) => {
    const next = { ...e };
    if (JSON.stringify(val) === JSON.stringify(r.value)) delete next[r.key];
    else next[r.key] = val;
    return next;
  });
  // The repository's own values show in Settings › Repository and the rule lists in Settings › Permissions; this section holds what the
  // profile and overrides change, including the permission settings (such as the permission mode), which keep their controls here.
  const groups = CONFIG_GROUPS.filter((g) => g !== REPOSITORY_GROUP && (rows.get(g)?.length ?? 0) > 0);
  return (
    <View style={{ flex: 1 }}>
      <ScrollView ref={(node) => scroll.attach(node)} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ ...column, gap: space[6] }}>
          {v.errors.map((e) => <Banner key={e} text={e} />)}
          {v.warnings.filter((w) => / renamed to /.test(w)).map((w) => <MigrationWarningBanner key={w} warning={w} toast={toast} />)}
          <View onLayout={laidOut("profile")}>
            <Profiles view={v} toast={toast} onChanged={refresh} edits={dirtyCount} onDiscard={clear} />
          </View>
          <OverridesStrip repo={repo} view={v} toast={toast} onChanged={refresh} />
          {groups.map((g) => {
            const { steppers, rest } = g === "Capacity" ? capacityRows(rows.get(g) ?? []) : { steppers: [], rest: rows.get(g) ?? [] };
            return (
              <View key={g} onLayout={g === "Capacity" ? laidOut("capacity") : undefined}>
              <SettingGroup title={t(GROUP_TITLE[g])}>
                {steppers.map((r) => (
                  <CapacityRow key={r.key} row={r} edit={r.key in edits ? edits[r.key] : undefined} onEdit={(val) => editKey(r, val)}
                    onMenu={(anchor) => setMenu({ row: r, anchor })} onOverride={() => setOverriding({ row: r, initial: r.key in edits ? edits[r.key] : undefined })} />
                ))}
                {rest.map((r) => (
                  <ValueRow key={r.key} row={r} gen={gen} edit={r.key in edits ? edits[r.key] : undefined} onEdit={(val) => editKey(r, val)}
                    onMenu={(anchor) => setMenu({ row: r, anchor })} />
                ))}
              </SettingGroup>
              </View>
            );
          })}
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ ...column, flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {changed.length ? (
              <>
                <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{noProfile ? t("settings.apm.noProfile") : t("settings.apm.changesTo", { count: changed.length, profile: targets })}</Text>
                {compact ? null : <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{changed.join(" · ")}</Text>}
              </>
            ) : null}
          </View>
          <Btn kind="quiet" label={t("common.discard")} a11y={t("settings.apm.discardA11y")} disabled={!changed.length} onPress={clear} />
          <Btn kind="accent" label={t("settings.apm.review")} a11y={t("settings.apm.reviewA11y")} disabled={!changed.length || noProfile} onPress={() => setReview(true)} />
        </View>
      </View>
      <SaveDialog open={review} repo={repo} view={v} edits={edits} toast={toast} onClose={() => setReview(false)} onSaved={(keys) => {
        // The keys that were written leave the draft; the keys of a failed write stay (with the dialog's error).
        setEdits((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k))));
        setGen((g) => g + 1);
        void refresh();
      }} />
      <RowMenu row={menu?.row ?? null} anchor={menu?.anchor ?? null} repo={repo} view={v} toast={toast} onClose={() => setMenu(null)} onResetDone={(k) => setMenu((m) => (m?.row.key === k ? null : m))} onChanged={refresh}
        onOverride={(r) => { setMenu(null); setOverriding({ row: r }); }} onExplain={(k) => { setMenu(null); setExplaining(k); }}
        onEdit={(k) => { setMenu(null); setTimeout(() => focusRowControl(k, focusDoc(), cssEscaper(globalThis), t("settings.apm.increase", { key: k })), 0); }} />
      <OverrideDialog row={overriding?.row ?? null} initial={overriding?.initial} repo={repo} toast={toast} onClose={() => setOverriding(null)} onDone={() => { setOverriding(null); void refresh(); }} />
      <ExplainSheet repo={repo} k={explaining} onClose={() => setExplaining(null)} />
    </View>
  );
}

// Asked before unsaved profile edits are dropped by leaving the page.
export function DiscardEditsDialog({ leaving, onKeep, onDiscard, action }: { leaving: { n: number } | null; onKeep(): void; onDiscard(): void; action?: string }) {
  const { c } = useUi();
  const t = useT();
  return (
    <Sheet title={t("settings.apm.discardTitle", { count: leaving?.n ?? 0 })} open={!!leaving} onOpenChange={(o) => { if (!o) onKeep(); }} contentContainerStyle={{ gap: space[3] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.apm.discardBody")}</Text>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
        <Btn kind="secondary" label={t("settings.apm.keepEditing")} a11y={t("settings.apm.keepEditing")} onPress={onKeep} />
        <Btn kind="danger" label={t("common.discard")} a11y={action ?? t("settings.apm.discardLeave")} onPress={onDiscard} />
      </View>
    </Sheet>
  );
}

/* ---------- Migration warning ---------- */

// A renamed-key warning without raw backticks and with a copyable command row (docs/design.md 9.4).
// Warnings without a backticked command show plain banner text.
export function MigrationWarningBanner({ warning, toast }: { warning: string; toast: ToastApi }) {
  const parsed: MigrationWarning = parseMigrationWarning(warning);
  return (
    <Banner text={parsed.text} tone="warning">
      {parsed.command ? <CommandRow command={parsed.command} toast={toast} /> : null}
    </Banner>
  );
}

/* ---------- Badges ---------- */

// The source badge (9.4.1): a pill on surface2 (caption type); an override has a statusWarning 1px outline.
export function SourceBadge({ source }: { source: Source | "grant" }) {
  const { c } = useUi();
  const t = useT();
  const b = sourceBadge(source, useNow(), t, useBoardTimeZone());
  return (
    <View accessibilityLabel={t("common.source", { origin: b.text })} style={{ alignSelf: "center", height: 20, paddingHorizontal: space[2], borderRadius: radius.pill, justifyContent: "center", backgroundColor: c.surface2, borderWidth: 1, borderColor: b.kind === "override" ? c.statusWarning : "transparent" }}>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: b.kind === "override" ? c.statusWarning : b.kind === "kit" || b.kind === "repo" || b.kind === "host" ? c.foregroundMuted : c.foreground }}>{b.text}</Text>
    </View>
  );
}

/* ---------- Profile (9.4.2) ---------- */

function Profiles({ view, toast, onChanged, edits, onDiscard }: { view: ConfigView; toast: ToastApi; onChanged(): void; edits: number; onDiscard(): void }) {
  const { c } = useUi();
  const t = useT();
  const switchProfile = useRpc(profileUse);
  const diff = useRpc(profileDiff);
  const exp = useRpc(profileExport);
  const requests = useRequests();
  const [switching, setSwitching] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ diff: { key: string; a?: unknown; b?: unknown }[] } | { error: string } | null>(null);
  const [creating, setCreating] = useState<string | null | false>(false);
  const [diffing, setDiffing] = useState(false);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drain, setDrain] = useState(false);
  // The profile chosen while edits were unsaved, held until the discard dialog is answered.
  const [holding, setHolding] = useState<string | null>(null);
  // A diff answer counts only for the newest ask and only while this page is mounted.
  const diffGuard = useRef(createRequestGuard());
  useEffect(() => { const g = diffGuard.current; return () => g.cancel(); }, []);
  const locals = view.profiles.filter((p) => p.kind === "local");
  const templates = view.profiles.filter((p) => p.kind === "template");
  const ask = (name: string) => {
    setSwitching(name);
    setDrain(false);
    setPreview(null);
    const token = diffGuard.current.begin();
    if (view.profile) diff({ repo: view.repo, a: view.profile, b: name }).then((d) => { if (diffGuard.current.isCurrent(token)) setPreview({ diff: d.diff }); }, (e) => { if (diffGuard.current.isCurrent(token)) setPreview({ error: msg(e) }); });
    else setPreview({ diff: [] });
  };
  const doSwitch = async () => {
    if (!switching) return;
    setBusy(true);
    try {
      await switchProfile({ repo: view.repo, name: switching, drain });
      toast.show(t("settings.apm.switched", { name: switching }), { variant: "success" });
      setSwitching(null);
      onChanged();
    } catch (e) {
      toast.error(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const suggest = async () => {
    if (!view.profile) return;
    try {
      const { text } = await exp({ repo: view.repo, name: view.profile });
      const body = t("settings.apm.suggestBody", { name: view.profile, yaml: text.trim() });
      if (requests) requests.compose(view.repo, body);
      else void copyText(body).then(() => toast.show(t("settings.apm.templateCopied")));
    } catch (e) {
      toast.error(msg(e));
    }
  };
  return (
    <>
      <SettingGroup title={t("settings.apm.profile")} aside={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          {view.profile ? <Btn kind="quiet" label={t("settings.apm.diff")} a11y={t("settings.apm.diffA11y")} onPress={() => setDiffing(true)} /> : null}
          <Btn kind="quiet" label={t("settings.apm.new")} a11y={t("settings.apm.newA11y")} onPress={() => setCreating(null)} />
        </View>
      }>
        <SettingRow label={t("settings.apm.active")} note={!view.profile ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t("settings.apm.noProfileNote")}</Text> : null}>
          <Btn kind="secondary" label={view.profile ?? t("common.none")} iconRight="ChevronDown" a11y={t("settings.apm.profileSwitchA11y", { name: view.profile ?? t("settings.apm.profileNone") })} onPress={() => setPicking(true)} />
        </SettingRow>
      </SettingGroup>
      <Sheet title={t("settings.apm.profile")} open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {locals.map((p) => <PickRow key={p.name} label={p.name} current={p.active} detail={p.default ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>{t("settings.apm.profileDefault")}</Text> : undefined} sub={p.repos?.length ? p.repos.join(", ") : undefined} onPress={() => { setPicking(false); if (profileChoice(edits) === "ask") setHolding(p.name); else ask(p.name); }} />)}
        {templates.map((p) => <PickRow key={p.name} label={t("settings.apm.createFromTemplate", { name: p.name.replace(/^repo:/, "") })} current={false} onPress={() => { setPicking(false); setCreating(p.name); }} />)}
        <PickRow label={t("settings.apm.suggest")} current={false} disabled={!view.profile} onPress={() => { setPicking(false); void suggest(); }} />
      </Sheet>
      <Sheet title={switching ? t("settings.apm.switchTitle", { name: switching }) : t("settings.apm.switchProfile")} open={!!switching} onOpenChange={(o) => { if (!o) setSwitching(null); }} contentContainerStyle={{ gap: space[3] }} footer={
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} onPress={() => setSwitching(null)} />
          <Btn kind="accent" label={t("settings.apm.switchTo", { name: switching ?? "" })} a11y={t("settings.apm.switchTo", { name: switching ?? "" })} disabled={busy} onPress={() => void doSwitch()} />
        </View>
      }>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2] }}>
          <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("settings.apm.drain")}</Text>
          <Switch label={t("settings.apm.drainA11y")} value={drain} onValueChange={setDrain} />
        </View>
        {!preview ? <Skeleton h={56} /> : "error" in preview ? <InlineError text={t("settings.apm.compareFailed", { error: preview.error })} /> : <DiffList diff={preview.diff} a={view.profile ?? t("settings.apm.now")} b={switching ?? ""} />}
      </Sheet>
      <DiscardEditsDialog leaving={holding ? { n: edits } : null} action={t("settings.apm.discardSwitch")} onKeep={() => setHolding(null)}
        onDiscard={() => { const name = holding; setHolding(null); onDiscard(); if (name) ask(name); }} />
      <NewProfile open={creating !== false} from={creating || null} view={view} toast={toast} onClose={() => setCreating(false)} onDone={() => { setCreating(false); onChanged(); }} />
      <DiffSheet open={diffing} view={view} onClose={() => setDiffing(false)} />
    </>
  );
}

function DiffList({ diff, a, b }: { diff: { key: string; a?: unknown; b?: unknown }[]; a: string; b: string }) {
  const { c } = useUi();
  const t = useT();
  if (!diff.length) return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.apm.sameValues", { a, b })}</Text>;
  return (
    <View style={{ borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      {diff.map((d, i) => (
        <View key={d.key} style={{ paddingHorizontal: space[3], paddingVertical: space[2], gap: space[1], borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{d.key}</Text>
          <OldNew a={d.a} b={d.b} />
        </View>
      ))}
    </View>
  );
}
function OldNew({ a, b }: { a?: unknown; b?: unknown }) {
  const { c } = useUi();
  const t = useT();
  const cell = (v: unknown, strong: boolean) => (
    <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: strong ? c.foreground : c.foregroundMuted, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{v === undefined ? t("settings.apm.unset") : showValue(v)}</Text>
  );
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>{cell(a, false)}<Icon name="ArrowRight" size={12} color={c.foregroundMuted} />{cell(b, true)}</View>;
}

function DiffSheet({ open, view, onClose }: { open: boolean; view: ConfigView; onClose(): void }) {
  const { c } = useUi();
  const t = useT();
  const diff = useRpc(profileDiff);
  const [b, setB] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["apm", "config", view.repo, "diff", view.profile, b], queryFn: () => diff({ repo: view.repo, a: view.profile!, ...(b ? { b } : {}) }), enabled: open && !!view.profile });
  const others = view.profiles.filter((p) => !p.active);
  return (
    <Sheet title={t("settings.apm.diffTitle", { name: view.profile ?? "" })} open={open} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        {[{ name: null as string | null, label: t("settings.apm.withEffect") }, ...others.map((p) => ({ name: p.name, label: p.name }))].map((o) => {
          const on = o.name === b;
          return (
            <Pressable key={o.name ?? "now"} accessibilityRole="radio" aria-checked={on} onPress={() => setB(o.name)}
              style={{ height: 32, paddingHorizontal: space[2] + optical, borderRadius: radius.control, borderWidth: 1, justifyContent: "center", borderColor: on ? c.foreground : c.border, backgroundColor: on ? c.surface2 : c.surface0 }}>
              <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {q.error ? <InlineError text={msg(q.error)} onRetry={() => void q.refetch()} /> : !q.data ? <Skeleton h={56} /> : <DiffList diff={q.data.diff} a={q.data.a} b={q.data.b} />}
    </Sheet>
  );
}

// An example profile name for the input hint: a file name, which no language changes.
const EXAMPLE_PROFILE = "claude-only";

type NewProfileProps = { from: string | null; view: ConfigView; toast: ToastApi; onClose(): void; onDone(): void };

// The body mounts only while the sheet is open, so every open starts with an empty name, no error and `from` as the source.
function NewProfile({ open, ...p }: NewProfileProps & { open: boolean }) {
  return open ? <NewProfileBody {...p} /> : null;
}

function NewProfileBody({ from, view, toast, onClose, onDone }: NewProfileProps) {
  const { c } = useUi();
  const t = useT();
  const create = useRpc(profileNew);
  const [name, setName] = useState("");
  const [base, setBase] = useState<string | null>(from);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await create({ repo: view.repo, name: name.trim(), ...(base ? { from: base } : {}) });
      toast.show(t("settings.apm.created", { name: name.trim() }), { variant: "success" });
      onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={t("settings.apm.newA11y")} open onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[3] }} footer={
      <>
        {error ? <InlineError text={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} onPress={onClose} />
          <Btn kind="accent" label={t("settings.apm.create")} a11y={t("settings.apm.createA11y")} disabled={busy || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name.trim())} onPress={() => void submit()} />
        </View>
      </>
    }>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("settings.apm.name")}</Text>
      <TextInput defaultValue="" onChangeText={setName} placeholder={EXAMPLE_PROFILE} autoCapitalize="none" accessibilityLabel={t("settings.apm.profileName")} />
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("settings.apm.startFrom")}</Text>
      <View style={{ gap: 0 }}>
        <PickRow label={t("settings.apm.empty")} current={!base} onPress={() => setBase(null)} />
        {view.profiles.map((p) => <PickRow key={p.name} label={p.kind === "template" ? t("settings.apm.templateName", { name: p.name.replace(/^repo:/, "") }) : p.name} current={base === p.name} onPress={() => setBase(p.name)} />)}
      </View>
    </Sheet>
  );
}

/* ---------- Overrides (9.4.3) ---------- */

function OverridesStrip({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const t = useT();
  const release = useRpc(runtimeRelease);
  const now = useNow();
  const timeZone = useBoardTimeZone();
  const flight = useFlight();
  const entries: RuntimeEntry[] = Object.entries(view.sources)
    .filter(([, s]) => s.layer === "runtime" && s.id)
    .map(([key, s]) => ({ id: s.id!, kind: "override" as const, at: "", by: s.by ?? "", reason: s.reason, until: s.until, key, value: valueAt(view.config, key) }));
  if (!entries.length) return null;
  return (
    <SettingGroup title={t("settings.apm.overrides")}>
      {entries.map((e) => (
        <SettingRow key={e.id} {...rowLabel(e.key ?? "", t)} wrapLabel
          trailing={<Btn kind="quiet" label={t("settings.apm.remove")} a11y={t("settings.apm.removeA11y", { key: e.key ?? "" })} state={flight.busy(`rm:${e.id}`) ? "busy" : undefined} disabled={flight.busy(`rm:${e.id}`)}
            onPress={() => void flight.run(`rm:${e.id}`, () => release({ repo, id: e.id })).then((ran) => { if (ran) { toast.show(t("settings.apm.overrideRemoved"), { variant: "success" }); onChanged(); } }, (err) => toast.error(msg(err)))} />}>
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{[runtimeWhat(e, t), untilText(e.until, now, t, timeZone), t("settings.apm.by", { name: e.by }), e.reason].filter(Boolean).join(" · ")}</Text>
        </SettingRow>
      ))}
    </SettingGroup>
  );
}

/* ---------- Value rows (9.4.4) ---------- */

type Box = { x: number; y: number; width: number; height: number };

// The ⋯ trigger of a menu. It reports its own box in window coordinates, which an anchored menu opens from.
function MenuTrigger({ label, onOpen }: { label: string; onOpen(anchor: Box): void }) {
  const ref = useRef<View>(null);
  return (
    <View ref={ref} collapsable={false}>
      <IconButton icon="Ellipsis" label={label} onPress={() => {
        if (ref.current) ref.current.measureInWindow((x, y, width, height) => onOpen({ x, y, width, height }));
        else onOpen({ x: 0, y: 0, width: 0, height: 0 });
      }} />
    </View>
  );
}

function ValueRow({ row, gen, edit, onEdit, onMenu }: { row: ConfigRow; gen: number; edit: unknown; onEdit(v: unknown): void; onMenu(anchor: Box): void }) {
  const { c } = useUi();
  const t = useT();
  const edited = edit !== undefined;
  const value = edited ? edit : row.value;
  const bool = typeof row.value === "boolean";
  const mono = typeof value !== "string";
  const errors = edited ? changeErrors(row.key, value) : [];
  const control: ReactNode = !row.editable ? (
    <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{showValue(row.value)}</Text>
  ) : bool ? (
    <Switch label={row.key} value={value === true} onValueChange={onEdit} />
  ) : (
    <SettingInput key={`${gen}:${showValue(row.value)}`} label={row.key} value={showValue(value)} mono={mono} onChangeText={(s) => onEdit(parseValue(s, row.key))} invalid={!!errors.length} />
  );
  return (
    <SettingRow {...rowLabel(row.key, t)} wrapLabel inline={bool && row.editable} error={errors.length ? errors.join("; ") : null}
      badge={showsSourceBadge(row.source) ? <SourceBadge source={row.source} /> : undefined} trailing={<MenuTrigger label={t("settings.apm.moreFor", { key: row.key })} onOpen={onMenu} />}
      note={edited ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>{t("settings.apm.edited")}</Text> : null}>
      {control}
    </SettingRow>
  );
}

// A Capacity quick-control row (docs/design.md 9.4.2): a number stepper and a direct Override for a while…. A press edits the draft only;
// the value is written by Review and save, like any other key. The ⋯ menu keeps Reset to base and Explain.
function CapacityRow({ row, edit, onEdit, onMenu, onOverride }: { row: ConfigRow; edit: unknown; onEdit(v: unknown): void; onMenu(anchor: Box): void; onOverride(): void }) {
  const { c, touch, compact } = useUi();
  const t = useT();
  const edited = edit !== undefined;
  const value = edited ? edit : row.value;
  const errors = edited ? changeErrors(row.key, value) : [];
  const min = stepMin(row.key);
  const size = touch ? 44 : 36;
  const step = (label: MessageKey, icon: string, dir: 1 | -1) => (
    <Press accessibilityRole="button" accessibilityLabel={t(label, { key: row.key })} disabled={dir < 0 && !canStepDown(row.key, value)} onPress={() => onEdit(stepValue(row.key, value, dir))}
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Icon name={icon} size={16} color={dir < 0 && !canStepDown(row.key, value) ? c.foregroundMuted : c.foreground} />
    </Press>
  );
  return (
    <SettingRow {...rowLabel(row.key, t)} wrapLabel error={errors.length ? errors.join("; ") : null}
      badge={showsSourceBadge(row.source) ? <SourceBadge source={row.source} /> : undefined} trailing={<MenuTrigger label={t("settings.apm.moreFor", { key: row.key })} onOpen={onMenu} />}
      note={edited ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>{t("settings.apm.edited")}</Text> : null}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], alignSelf: compact ? "stretch" : "flex-start" }}>
        <View role="group" accessibilityLabel={t("settings.apm.stepperGroup", { key: row.key, min })} style={{ flexDirection: "row", alignItems: "center", height: size, borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
          {step("settings.apm.decrease", "Minus", -1)}
          <Text accessibilityLiveRegion="polite" style={{ minWidth: 32, textAlign: "center", fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: ["tabular-nums"] }}>{stepText(value)}</Text>
          {step("settings.apm.increase", "Plus", 1)}
        </View>
        <View style={compact ? { alignSelf: "stretch", flexBasis: "100%" } : undefined}>
          <Btn kind="secondary" label={t("settings.apm.overrideWhile")} a11y={t("settings.apm.overrideKeyA11y", { key: row.key })} full={compact} onPress={onOverride} />
        </View>
      </View>
    </SettingRow>
  );
}

// The first item of the menu: where the change is saved. A key whose home is settings.yml (new layout) has no profile to name.
function ChangeRow({ view, k, onEdit }: { view: ConfigView; k: string; onEdit(k: string): void }) {
  const t = useT();
  if (saveTargetOf(view, k).to === "settings") return <PickRow label={t("settings.apm.changeInSettings")} current={false} onPress={() => onEdit(k)} />;
  return <PickRow label={view.profile ? t("settings.apm.changeInProfileNamed", { name: view.profile }) : t("settings.apm.changeInProfile")} current={false} disabled={!view.profile} onPress={() => onEdit(k)} />;
}

// The row menu: Change in profile, Override for a while, Reset to base, Explain. Wide opens from the ⋯ trigger; compact is a bottom sheet.
function RowMenu(p: { row: ConfigRow | null; anchor: Box | null; repo: string; view: ConfigView; toast: ToastApi; onClose(): void; onResetDone(key: string): void; onChanged(): void; onOverride(r: ConfigRow): void; onExplain(k: string): void; onEdit(k: string): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const save = useRpc(profileSave);
  const saveSettings = useRpc(settingsSave);
  const release = useRpc(runtimeRelease);
  const flight = useFlight();
  const r = p.row;
  const resetId = r ? `reset:${r.key}` : "";
  // Reset removes the key from the file whose layer wins it now: the override, the profile, or settings.yml (new layout only).
  const resetLayer = r ? resetLayerOf(p.view, r) : null;
  const reset = async () => {
    if (!r) return;
    try {
      const ran = await flight.run(resetId, async () => {
        if (resetLayer === "runtime" && r.source.id) await release({ repo: p.repo, id: r.source.id });
        else if (resetLayer === "profile" && p.view.profile) await save({ repo: p.repo, name: p.view.profile, changes: { [r.key]: null } });
        else if (resetLayer === "settings") await saveSettings({ repo: p.repo, changes: { [r.key]: null }, ...(r.source.repo ? { settingsRepo: r.source.repo } : {}) });
      });
      if (!ran) return;
      p.toast.show(t("settings.apm.reset", { key: r.key }), { variant: "success" });
      p.onResetDone(r.key);
      p.onChanged();
    } catch (e) {
      p.toast.error(msg(e));
    }
  };
  const resettable = resetLayer === "runtime" || resetLayer === "settings" || (resetLayer === "profile" && !!p.view.profile);
  const items = r ? (
    <>
      {r.editable ? (
        <>
          <ChangeRow view={p.view} k={r.key} onEdit={p.onEdit} />
          <PickRow label={t("settings.apm.overrideWhile")} current={false} onPress={() => p.onOverride(r)} />
          <PickRow label={r.source.layer === "runtime" ? t("settings.apm.removeOverride") : t("settings.apm.resetToBase")} current={false} disabled={!resettable || flight.busy(resetId)} onPress={() => void reset()} />
        </>
      ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted, padding: space[2] }}>{t("settings.apm.repoFact", { file: repoFileOf(p.view) })}</Text>}
      <PickRow label={t("settings.apm.explain")} current={false} onPress={() => p.onExplain(r.key)} />
    </>
  ) : null;
  if (!compact) return <AnchoredMenu anchor={r ? p.anchor : null} onClose={p.onClose} label={r ? t("settings.apm.actionsFor", { key: r.key }) : t("settings.apm.actions")}>{items}</AnchoredMenu>;
  return (
    <Sheet title={r?.key ?? t("settings.apm.value")} open={!!r} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[2] }}>{items}</Sheet>
  );
}

function ExplainSheet({ repo, k, onClose }: { repo: string; k: string | null; onClose(): void }) {
  const { c } = useUi();
  const t = useT();
  const explain = useRpc(configExplain);
  const q = useQuery({ queryKey: ["apm", "config", repo, "explain", k], queryFn: () => explain({ repo, key: k! }), enabled: !!k });
  const chain = q.data?.chain ?? [];
  return (
    <Sheet title={k ? t("settings.apm.explainKey", { key: k }) : t("settings.apm.explain")} open={!!k} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[2] }}>
      {q.error ? <InlineError text={msg(q.error)} /> : !q.data ? <Skeleton h={56} /> : !chain.length
        ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.apm.noLayer")}</Text>
        : chain.map((s, i) => (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
            <Icon name={i === chain.length - 1 ? "Check" : "Minus"} size={14} color={i === chain.length - 1 ? c.foreground : c.foregroundMuted} />
            <SourceBadge source={s} />
            <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: s.replaced ? c.foregroundMuted : c.foreground, textDecorationLine: i < chain.length - 1 ? "line-through" : "none" }}>
              {s.replaced ? t("settings.apm.replacedBy", { name: s.replaced }) : showValue(s.value)}
            </Text>
          </View>
        ))}
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("settings.apm.layers")}</Text>
    </Sheet>
  );
}

/* ---------- Grants (Permissions group) ---------- */

// Settings › This machine › Permissions: the rules of the selected repository. The configuration read gives the profile and
// grants, the rule lists come from `apm.permissions.get`; both show together, so the section needs no row to open it.
export function PermissionsPage({ repo }: { repo: string }) {
  const { compact } = useUi();
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const { view: q, v, blocked } = useConfigReads(repo, "view");
  const pad = compact ? space[3] : space[6];
  const refresh = () => refreshConfig(qc, repo);
  let body: ReactNode = <Skeleton h={88} r={radius.panel} />;
  if (q.error && !v) body = <Banner text={t("settings.apm.readFailed", { repo, error: msg(q.error) })} onRetry={() => void q.refetch()} />;
  else if (v && !blocked) body = <SettingGroup title={t("settings.apm.group.permissions")}><PermissionsGroup repo={repo} view={v} toast={toast} onChanged={refresh} /></SettingGroup>;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
      <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center" }}>{body}</View>
    </ScrollView>
  );
}

// The rule lists are read with the section (`apm.permissions.get`). A reply with no rules (an older apm-flow) shows the grants list.
function PermissionsGroup({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const t = useT();
  const get = useRpc(permissionsGet);
  const q = useQuery({ queryKey: PERMISSIONS_KEY(repo), queryFn: () => get({ repo }) });
  if (q.error && !q.data) return <SettingRow label={t("settings.perm.open")}><InlineError text={msg(q.error)} onRetry={() => void q.refetch()} /></SettingRow>;
  if (!q.data) return <Skeleton h={88} r={radius.panel} />;
  return q.data.permissionRules ? <PermissionSettings repo={repo} view={view} perm={q.data} toast={toast} onChanged={onChanged} /> : <Grants repo={repo} view={view} toast={toast} onChanged={onChanged} />;
}

function Grants({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const t = useT();
  const revoke = useRpc(grantRevoke);
  const timeZone = useBoardTimeZone();
  const flight = useFlight();
  const confirm = useConfirm(REVOKE_CONFIRM_MS);
  const sure = confirm.armed;
  if (!view.grants.length) return <SettingRow label={t("settings.apm.grants")}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("common.none")}</Text></SettingRow>;
  return (
    <>
      {view.grants.map((g) => (
        <SettingRow key={g.id} label={t("settings.apm.mayRun", { role: g.role })} wrapLabel badge={<SourceBadge source="grant" />}
          trailing={<Btn kind={sure === g.id ? "secondary" : "quiet"} label={sure === g.id ? t("settings.apm.confirmRevoke") : t("settings.apm.revoke")} a11y={t("settings.apm.revokeA11y", { role: g.role, pattern: g.pattern })}
            state={flight.busy(`revoke:${g.id}`) ? "busy" : undefined} disabled={flight.busy(`revoke:${g.id}`)}
            onPress={() => {
              if (confirm.press(g.id) !== "confirm") return;
              void flight.run(`revoke:${g.id}`, () => revoke({ repo, id: g.id })).then((ran) => { if (ran) { toast.show(t("settings.apm.revoked"), { variant: "success" }); onChanged(); } }, (e) => toast.error(msg(e)));
            }} />}
          note={<Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{[t("settings.apm.by", { name: g.by }), localDate(g.at, timeZone), g.reason].filter(Boolean).join(" · ")}</Text>}>
          <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{g.pattern}</Text>
        </SettingRow>
      ))}
    </>
  );
}

/* ---------- Save (9.4.5) and override (9.4.6) dialogs ---------- */

// What was saved, kept when the dialog switches to its confirmed state: the edits are cleared and the config refetched by then.
type Saved = { k: string; a: unknown; b: unknown; where: SaveFile }[];

function SaveDialog(p: { open: boolean; repo: string; view: ConfigView; edits: Edits; toast: ToastApi; onClose(): void; onSaved(keys: string[]): void }) {
  const { c } = useUi();
  const t = useT();
  const saveProfile = useRpc(profileSave);
  const saveSettings = useRpc(settingsSave);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ rows: Saved; name: string } | null>(null);
  const keys = Object.keys(p.edits);
  const errors = Object.fromEntries(keys.map((k) => [k, changeErrors(k, p.edits[k])]));
  const bad = keys.some((k) => errors[k].length);
  // Each key saves to its home: the profile badge or the settings.yml badge shows where.
  const name = saveTargets(p.view, p.edits) || (p.view.profile ?? "");
  const rows: Saved = done?.rows ?? keys.map((k) => ({ k, a: valueAt(p.view.config, k), b: p.edits[k] === null ? undefined : p.edits[k], where: saveFileOf(p.view, k) }));
  const badgeOf = (k: string): Source => {
    const target = saveTargetOf(p.view, k);
    return target.to === "profile" ? { layer: "profile", profile: p.view.profile ?? "" } : { layer: "settings", ...(target.repo ? { repo: target.repo } : {}) };
  };
  const submit = async () => {
    setBusy(true);
    setError(null);
    const snapshot = rows;
    const shown = name;
    try {
      const out = await runSaves(p.view, p.edits, {
        profile: (profile, changes) => saveProfile({ repo: p.repo, name: profile, changes }),
        settings: (changes, settingsRepo) => saveSettings({ repo: p.repo, changes, ...(settingsRepo ? { settingsRepo } : {}) }),
      }, msg);
      if (out.saved.length) {
        p.toast.show(t("settings.apm.savedTo", { name: out.targets.join(", ") }), { variant: "success" });
        p.onSaved(out.saved);
      }
      // Part of the draft can be written while another part fails: the dialog keeps the failed keys, each target with its own error.
      if (out.failed.length) setError(out.failed.map((f) => `${f.target}: ${f.error}`).join("; "));
      else setDone({ rows: snapshot, name: shown });
    } finally {
      setBusy(false);
    }
  };
  const close = () => { setDone(null); setError(null); p.onClose(); };
  return (
    <Sheet title={done ? t("settings.apm.savedTo", { name: done.name }) : t("settings.apm.saveTitle", { count: keys.length, name })} open={p.open} onOpenChange={(o) => { if (!o) close(); }} contentContainerStyle={{ gap: space[3] }} footer={
      <>
        {error ? <InlineError text={t("settings.apm.notSaved", { error })} onRetry={() => void submit()} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          {done ? <Btn kind="accent" label={t("common.done")} icon="Check" a11y={t("common.close")} onPress={close} /> : (
            <>
              <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} disabled={busy} onPress={close} />
              <Btn kind="accent" label={busy ? t("common.saving") : t("settings.apm.saveTo", { name })} a11y={t("settings.apm.saveTo", { name })} disabled={bad || busy || !keys.length} onPress={() => void submit()} />
            </>
          )}
        </View>
      </>
    }>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.apm.applies")}</Text>
      <View style={{ borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        {rows.map((r, i) => (
          <View key={r.k} style={{ paddingHorizontal: space[3], paddingVertical: space[2], gap: space[1], borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space[2] }}>
              <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{r.k}</Text>
              {done ? <Icon name="Check" size={14} color={c.statusSuccess} /> : <SourceBadge source={badgeOf(r.k)} />}
            </View>
            <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>
              {Platform.OS === "web"
                ? splitDottedKey(t("settings.key.where", { file: r.where.file, path: r.where.keyPath })).map((seg, idx, arr) => (
                  <Text key={idx}>{seg}{idx < arr.length - 1 ? createElement("wbr" as never) : null}</Text>
                ))
                : t("settings.key.where", { file: r.where.file, path: r.where.keyPath })}
            </Text>
            <OldNew a={r.a} b={r.b} />
            {!done && errors[r.k]?.length ? <InlineError text={errors[r.k].join("; ")} /> : null}
          </View>
        ))}
      </View>
      {p.view.file && (done || Object.keys(splitSave(p.view, p.edits).profile).length) ? <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{p.view.file}</Text> : null}
    </Sheet>
  );
}

const FOR_TEXT: Record<OverrideFor, MessageKey> = { "1h": "settings.apm.for1h", "2h": "settings.apm.for2h", tomorrow: "settings.apm.forTomorrow", custom: "settings.apm.forCustom" };

type OverrideProps = { row: ConfigRow | null; initial?: unknown; repo: string; toast: ToastApi; onClose(): void; onDone(): void };

// The body mounts only while a row is set and remounts per row, so choice, custom, reason and error start fresh on each open.
function OverrideDialog(p: OverrideProps) {
  return p.row ? <OverrideBody key={p.row.key} {...p} row={p.row} /> : null;
}

function OverrideBody(p: OverrideProps & { row: ConfigRow }) {
  const { c } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const add = useRpc(overrideAdd);
  const [text, setText] = useState<string | null>(null);
  const [choice, setChoice] = useState<OverrideFor>("2h");
  const [custom, setCustom] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const r = p.row;
  const start = showValue(p.initial !== undefined ? p.initial : r.value);
  const value = parseValue(text ?? start, r.key);
  const errors = changeErrors(r.key, value);
  const now = useNow();
  const until = overrideUntil(choice, custom, now, timeZone);
  const label = choice === "custom" ? (custom.trim() ? t("settings.apm.overrideFor", { text: custom.trim() }) : t("settings.apm.override")) : choice === "tomorrow" ? t("settings.apm.overrideUntil") : t("settings.apm.overrideFor", { text: t(FOR_TEXT[choice]) });
  const close = p.onClose;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await add({ repo: p.repo, key: r.key, value, for: overrideUntil(choice, custom, nowMs(), timeZone), reason: reason.trim() });
      p.toast.show(t("settings.apm.overridden", { key: r.key }), { variant: "success" });
      p.onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={t("settings.apm.overrideTitle")} open onOpenChange={(o) => { if (!o) close(); }} contentContainerStyle={{ gap: space[3] }} footer={(
      <>
        {error ? <InlineError text={t("settings.apm.notOverridden", { error })} onRetry={() => void submit()} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} onPress={close} />
          <Btn kind="accent" label={label} a11y={label} disabled={busy || !!errors.length || !reason.trim() || !until} onPress={() => void submit()} />
        </View>
      </>
    )}>
      {(
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
            <Text style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{r.key}</Text>
            <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{showValue(r.value)}</Text>
          </View>
          <TextInput key={`${r.key}:${start}`} defaultValue={start} onChangeText={setText} accessibilityLabel={t("settings.apm.newValue")} autoCapitalize="none" />
          {errors.length ? <InlineError text={errors.join("; ")} /> : null}
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("settings.apm.for")}</Text>
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", alignSelf: "flex-start", backgroundColor: c.surface2, borderRadius: radius.card, padding: optical }}>
            {OVERRIDE_FOR.map((f) => {
              const on = f === choice;
              return (
                <Pressable key={f} accessibilityRole="radio" aria-checked={on} onPress={() => setChoice(f)}
                  style={{ height: 28, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, justifyContent: "center", borderColor: on ? c.border : "transparent", backgroundColor: on ? c.surface0 : "transparent" }}>
                  <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{t(FOR_TEXT[f])}</Text>
                </Pressable>
              );
            })}
          </View>
          {choice === "custom" ? <TextInput defaultValue={custom} onChangeText={setCustom} placeholder={t("settings.apm.customPlaceholder")} autoCapitalize="none" accessibilityLabel={t("settings.apm.customDuration")} /> : null}
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("settings.apm.reason")}</Text>
          <TextInput defaultValue="" onChangeText={setReason} placeholder={t("settings.apm.reasonPlaceholder")} accessibilityLabel={t("settings.apm.reason")} />
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("settings.apm.expires", { value: showValue(r.value) })}</Text>
        </>
      )}
    </Sheet>
  );
}
