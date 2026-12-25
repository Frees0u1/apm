// The APM configuration page (docs/design.md 9.4): the profile, the overrides, the effective config grouped with a source badge per
// value, the sticky save footer and its confirm dialog, and the override dialog. Writes go to a local profile or the runtime layer, never to a committed file.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useT } from "./i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRequestGuard } from "./requestGuard";
import { Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import {
  canStepDown, capacityRows, changeErrors, CONFIG_GROUPS, configExplain, configGet, configRows, grantRevoke, OVERRIDE_FOR, overrideAdd, overrideUntil, parseValue, profileDiff, profileExport,
  profileNew, profileSave, profileUse, runtimeRelease, runtimeWhat, showValue, sourceBadge, stepMin, stepText, stepValue, untilText, valueAt,
  type ConfigRow, type ConfigView, type OverrideFor, type RuntimeEntry, type Source,
} from "../shared/contracts";
import { AnchoredMenu, Banner, Btn, IconButton, InlineError, MONO, msg, PickRow, Press, SettingGroup, SettingInput, SettingRow, Sheet, Skeleton, Switch, useUi } from "./kit";
import { createFlight, focusRowControl, profileChoice, REVOKE_CONFIRM_MS, type Flight } from "./apm-config-actions";
import { useConfirm } from "./useConfirm";
import { cssEscaper, type FocusDoc } from "./focus-opener";
import { contentWidth, optical, radius, space, type } from "./tokens";
import { useRequests } from "./Requests";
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
export const REPOSITORY_GROUP = "From the repository";
const KEY = (repo: string) => ["apm", "config", repo];

// The configuration page of one repository (opened from the APM view). `onDirty` reports the number of unsaved edits, which
// the screen checks before anything leaves the page; Back asks through `onBack`, which the screen guards the same way.
export function ApmConfigPage({ repo, focus, onBack, onDirty }: { repo: string; focus?: "profile"; onBack(): void; onDirty(n: number): void }) {
  const { c, compact } = useUi();
  const scroller = useRef<NativeScrollView | null>(null);
  const didFocus = useRef(false);
  const toast = useToast();
  const qc = useQueryClient();
  const get = useRpc(configGet);
  const q = useQuery({ queryKey: KEY(repo), queryFn: () => get({ repo }) });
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
  const refresh = () => qc.invalidateQueries({ queryKey: KEY(repo) });
  const v = q.data;
  const rows = useMemo(() => (v ? configRows(v) : null), [v]);
  const pad = compact ? space[3] : space[6];
  const column = { width: "100%", maxWidth: contentWidth.panel, alignSelf: "center" } as const;
  if (q.error && !v) return <View style={{ padding: pad }}><View style={column}><Banner text={`Couldn't read the run settings of ${repo}: ${msg(q.error)}`} onRetry={() => void q.refetch()} /></View></View>;
  if (!v || !rows) return <View style={{ padding: pad }}><View style={{ ...column, gap: space[3] }}>{[0, 1, 2].map((i) => <Skeleton key={i} h={88} r={radius.panel} />)}</View></View>;
  const changed = Object.keys(edits);
  const editKey = (r: ConfigRow, val: unknown) => setEdits((e) => {
    const next = { ...e };
    if (JSON.stringify(val) === JSON.stringify(r.value)) delete next[r.key];
    else next[r.key] = val;
    return next;
  });
  // The repository's own values show in About (docs/design.md 2.4.2); this page holds what the profile and overrides change.
  const groups = CONFIG_GROUPS.filter((g) => g !== REPOSITORY_GROUP && ((rows.get(g)?.length ?? 0) > 0 || g === "Permissions"));
  return (
    <View style={{ flex: 1 }}>
      <ScrollView ref={scroller} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ ...column, gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={focus === "profile" ? "For you" : "APM"} a11y={focus === "profile" ? "Back to For you" : "Back to the APM view"} onPress={onBack} />
            <Text accessibilityRole="header" accessibilityLabel={`APM configuration · ${repo}`} numberOfLines={1} style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{compact ? repo : `APM configuration · ${repo}`}</Text>
          </View>
          {v.errors.map((e) => <Banner key={e} text={e} />)}
          <View onLayout={focus === "profile" ? (e) => {
            if (didFocus.current || !scroller.current) return;
            didFocus.current = true;
            scroller.current.scrollTo({ y: e.nativeEvent.layout.y + space[2], animated: false });
          } : undefined}>
            <Profiles view={v} toast={toast} onChanged={refresh} edits={dirtyCount} onDiscard={clear} />
          </View>
          <OverridesStrip repo={repo} view={v} toast={toast} onChanged={refresh} />
          {groups.map((g) => {
            const { steppers, rest } = g === "Capacity" ? capacityRows(rows.get(g) ?? []) : { steppers: [], rest: rows.get(g) ?? [] };
            return (
              <SettingGroup key={g} title={g}>
                {g === "Permissions" ? <Grants repo={repo} view={v} toast={toast} onChanged={refresh} /> : null}
                {steppers.map((r) => (
                  <CapacityRow key={r.key} row={r} edit={r.key in edits ? edits[r.key] : undefined} onEdit={(val) => editKey(r, val)}
                    onMenu={(anchor) => setMenu({ row: r, anchor })} onOverride={() => setOverriding({ row: r, initial: r.key in edits ? edits[r.key] : undefined })} />
                ))}
                {rest.map((r) => (
                  <ValueRow key={r.key} row={r} gen={gen} edit={r.key in edits ? edits[r.key] : undefined} onEdit={(val) => editKey(r, val)}
                    onMenu={(anchor) => setMenu({ row: r, anchor })} />
                ))}
              </SettingGroup>
            );
          })}
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ ...column, flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {changed.length ? (
              <>
                <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{v.profile ? `${changed.length} change${changed.length === 1 ? "" : "s"} to ${v.profile}` : "No active profile"}</Text>
                {compact ? null : <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{changed.join(" · ")}</Text>}
              </>
            ) : null}
          </View>
          <Btn kind="quiet" label="Discard" a11y="Discard the changes" disabled={!changed.length} onPress={clear} />
          <Btn kind="accent" label="Review and save" a11y="Review and save the changes" disabled={!changed.length || !v.profile} onPress={() => setReview(true)} />
        </View>
      </View>
      <SaveDialog open={review} repo={repo} view={v} edits={edits} toast={toast} onClose={() => setReview(false)} onSaved={() => { clear(); void refresh(); }} />
      <RowMenu row={menu?.row ?? null} anchor={menu?.anchor ?? null} repo={repo} view={v} toast={toast} onClose={() => setMenu(null)} onResetDone={(k) => setMenu((m) => (m?.row.key === k ? null : m))} onChanged={refresh}
        onOverride={(r) => { setMenu(null); setOverriding({ row: r }); }} onExplain={(k) => { setMenu(null); setExplaining(k); }}
        onEdit={(k) => { setMenu(null); setTimeout(() => focusRowControl(k, focusDoc(), cssEscaper(globalThis)), 0); }} />
      <OverrideDialog row={overriding?.row ?? null} initial={overriding?.initial} repo={repo} toast={toast} onClose={() => setOverriding(null)} onDone={() => { setOverriding(null); void refresh(); }} />
      <ExplainSheet repo={repo} k={explaining} onClose={() => setExplaining(null)} />
    </View>
  );
}

// Asked before unsaved profile edits are dropped by leaving the page.
export function DiscardEditsDialog({ leaving, onKeep, onDiscard, action = "Discard the changes and leave" }: { leaving: { n: number } | null; onKeep(): void; onDiscard(): void; action?: string }) {
  const { c } = useUi();
  return (
    <Sheet title={`Discard ${leaving?.n ?? 0} change${leaving?.n === 1 ? "" : "s"}?`} open={!!leaving} onOpenChange={(o) => { if (!o) onKeep(); }} contentContainerStyle={{ gap: space[3] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>The profile edits on this page are not saved.</Text>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
        <Btn kind="secondary" label="Keep editing" a11y="Keep editing" onPress={onKeep} />
        <Btn kind="danger" label="Discard" a11y={action ?? "Discard the changes and leave"} onPress={onDiscard} />
      </View>
    </Sheet>
  );
}

/* ---------- Badges ---------- */

// The source badge (9.4.1): a pill on surface2 (caption type); an override has a statusWarning 1px outline.
export function SourceBadge({ source }: { source: Source | "grant" }) {
  const { c } = useUi();
  const b = sourceBadge(source, useNow());
  return (
    <View accessibilityLabel={`Source: ${b.text}`} style={{ alignSelf: "center", height: 20, paddingHorizontal: space[2], borderRadius: radius.pill, justifyContent: "center", backgroundColor: c.surface2, borderWidth: 1, borderColor: b.kind === "override" ? c.statusWarning : "transparent" }}>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: b.kind === "override" ? c.statusWarning : b.kind === "kit" || b.kind === "repo" || b.kind === "host" ? c.foregroundMuted : c.foreground }}>{b.text}</Text>
    </View>
  );
}

/* ---------- Profile (9.4.2) ---------- */

function Profiles({ view, toast, onChanged, edits, onDiscard }: { view: ConfigView; toast: ToastApi; onChanged(): void; edits: number; onDiscard(): void }) {
  const { c } = useUi();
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
      toast.show(`Switched to ${switching} · takes effect within 30 s`, { variant: "success" });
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
      const body = `Add the profile template \`${view.profile}\`: save the file below as \`.github/apm/profiles/${view.profile}.yml\`.\n\n\`\`\`yaml\n${text.trim()}\n\`\`\`\n`;
      if (requests) requests.compose(view.repo, body);
      else void copyText(body).then(() => toast.show("Copied the template; propose it by PR"));
    } catch (e) {
      toast.error(msg(e));
    }
  };
  return (
    <>
      <SettingGroup title="Profile" aside={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          {view.profile ? <Btn kind="quiet" label="Diff" a11y="Compare the active profile with another" onPress={() => setDiffing(true)} /> : null}
          <Btn kind="quiet" label="New" a11y="New profile" onPress={() => setCreating(null)} />
        </View>
      }>
        <SettingRow label="Active" note={!view.profile ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>No active profile: the repository config and kit defaults apply</Text> : null}>
          <Btn kind="secondary" label={view.profile ?? "None"} iconRight="ChevronDown" a11y={`Profile: ${view.profile ?? "none"}. Switch`} onPress={() => setPicking(true)} />
        </SettingRow>
      </SettingGroup>
      <Sheet title="Profile" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {locals.map((p) => <PickRow key={p.name} label={p.name} current={p.active} onPress={() => { setPicking(false); if (profileChoice(edits) === "ask") setHolding(p.name); else ask(p.name); }} />)}
        {templates.map((p) => <PickRow key={p.name} label={`Create from template ${p.name.replace(/^repo:/, "")}`} current={false} onPress={() => { setPicking(false); setCreating(p.name); }} />)}
        <PickRow label="Suggest the active profile as a template" current={false} disabled={!view.profile} onPress={() => { setPicking(false); void suggest(); }} />
      </Sheet>
      <Sheet title={switching ? `Switch to ${switching}?` : "Switch profile"} open={!!switching} onOpenChange={(o) => { if (!o) setSwitching(null); }} contentContainerStyle={{ gap: space[3] }} footer={
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={() => setSwitching(null)} />
          <Btn kind="accent" label={`Switch to ${switching ?? ""}`} a11y={`Switch to ${switching}`} disabled={busy} onPress={() => void doSwitch()} />
        </View>
      }>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2] }}>
          <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Let them finish current work</Text>
          <Switch label="Let dropped providers finish current work" value={drain} onValueChange={setDrain} />
        </View>
        {!preview ? <Skeleton h={56} /> : "error" in preview ? <InlineError text={`Couldn't compare: ${preview.error}`} /> : <DiffList diff={preview.diff} a={view.profile ?? "now"} b={switching ?? ""} />}
      </Sheet>
      <DiscardEditsDialog leaving={holding ? { n: edits } : null} action="Discard the changes and switch" onKeep={() => setHolding(null)}
        onDiscard={() => { const name = holding; setHolding(null); onDiscard(); if (name) ask(name); }} />
      <NewProfile open={creating !== false} from={creating || null} view={view} toast={toast} onClose={() => setCreating(false)} onDone={() => { setCreating(false); onChanged(); }} />
      <DiffSheet open={diffing} view={view} onClose={() => setDiffing(false)} />
    </>
  );
}

function DiffList({ diff, a, b }: { diff: { key: string; a?: unknown; b?: unknown }[]; a: string; b: string }) {
  const { c } = useUi();
  if (!diff.length) return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{a} and {b} set the same values.</Text>;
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
  const cell = (v: unknown, strong: boolean) => (
    <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: strong ? c.foreground : c.foregroundMuted, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{v === undefined ? "(unset)" : showValue(v)}</Text>
  );
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>{cell(a, false)}<Icon name="ArrowRight" size={12} color={c.foregroundMuted} />{cell(b, true)}</View>;
}

function DiffSheet({ open, view, onClose }: { open: boolean; view: ConfigView; onClose(): void }) {
  const { c } = useUi();
  const diff = useRpc(profileDiff);
  const [b, setB] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["apm", "config", view.repo, "diff", view.profile, b], queryFn: () => diff({ repo: view.repo, a: view.profile!, ...(b ? { b } : {}) }), enabled: open && !!view.profile });
  const others = view.profiles.filter((p) => !p.active);
  return (
    <Sheet title={`Diff ${view.profile ?? ""}`} open={open} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        {[{ name: null as string | null, label: "with what is in effect" }, ...others.map((p) => ({ name: p.name, label: p.name }))].map((o) => {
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

type NewProfileProps = { from: string | null; view: ConfigView; toast: ToastApi; onClose(): void; onDone(): void };

// The body mounts only while the sheet is open, so every open starts with an empty name, no error and `from` as the source.
function NewProfile({ open, ...p }: NewProfileProps & { open: boolean }) {
  return open ? <NewProfileBody {...p} /> : null;
}

function NewProfileBody({ from, view, toast, onClose, onDone }: NewProfileProps) {
  const { c } = useUi();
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
      toast.show(`Created ${name.trim()}`, { variant: "success" });
      onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="New profile" open onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[3] }} footer={
      <>
        {error ? <InlineError text={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={onClose} />
          <Btn kind="accent" label="Create" a11y="Create the profile" disabled={busy || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name.trim())} onPress={() => void submit()} />
        </View>
      </>
    }>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Name</Text>
      <TextInput defaultValue="" onChangeText={setName} placeholder="claude-only" autoCapitalize="none" accessibilityLabel="Profile name" />
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Start from</Text>
      <View style={{ gap: 0 }}>
        <PickRow label="Empty" current={!base} onPress={() => setBase(null)} />
        {view.profiles.map((p) => <PickRow key={p.name} label={p.kind === "template" ? `${p.name.replace(/^repo:/, "")} (template)` : p.name} current={base === p.name} onPress={() => setBase(p.name)} />)}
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
  const flight = useFlight();
  const entries: RuntimeEntry[] = Object.entries(view.sources)
    .filter(([, s]) => s.layer === "runtime" && s.id)
    .map(([key, s]) => ({ id: s.id!, kind: "override" as const, at: "", by: s.by ?? "", reason: s.reason, until: s.until, key, value: valueAt(view.config, key) }));
  if (!entries.length) return null;
  return (
    <SettingGroup title="Overrides">
      {entries.map((e) => (
        <SettingRow key={e.id} label={e.key ?? ""} mono wrapLabel
          trailing={<Btn kind="quiet" label="Remove" a11y={`Remove the override of ${e.key}`} state={flight.busy(`rm:${e.id}`) ? "busy" : undefined} disabled={flight.busy(`rm:${e.id}`)}
            onPress={() => void flight.run(`rm:${e.id}`, () => release({ repo, id: e.id })).then((ran) => { if (ran) { toast.show("Override removed", { variant: "success" }); onChanged(); } }, (err) => toast.error(msg(err)))} />}>
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{[runtimeWhat(e), untilText(e.until, now, t), `by ${e.by}`, e.reason].filter(Boolean).join(" · ")}</Text>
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
    <SettingInput key={`${gen}:${showValue(row.value)}`} label={row.key} value={showValue(value)} mono={mono} onChangeText={(t) => onEdit(parseValue(t, row.key))} invalid={!!errors.length} />
  );
  return (
    <SettingRow label={row.key} mono wrapLabel inline={bool && row.editable} error={errors.length ? errors.join("; ") : null}
      badge={<SourceBadge source={row.source} />} trailing={<MenuTrigger label={`More for ${row.key}`} onOpen={onMenu} />}
      note={edited ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>● edited</Text> : null}>
      {control}
    </SettingRow>
  );
}

// A Capacity quick-control row (docs/design.md 9.4.2): a number stepper and a direct Override for a while…. A press edits the draft only;
// the value is written by Review and save, like any other key. The ⋯ menu keeps Reset to base and Explain.
function CapacityRow({ row, edit, onEdit, onMenu, onOverride }: { row: ConfigRow; edit: unknown; onEdit(v: unknown): void; onMenu(anchor: Box): void; onOverride(): void }) {
  const { c, touch, compact } = useUi();
  const edited = edit !== undefined;
  const value = edited ? edit : row.value;
  const errors = edited ? changeErrors(row.key, value) : [];
  const min = stepMin(row.key);
  const size = touch ? 44 : 36;
  const step = (label: string, icon: string, dir: 1 | -1) => (
    <Press accessibilityRole="button" accessibilityLabel={`${label} ${row.key}`} disabled={dir < 0 && !canStepDown(row.key, value)} onPress={() => onEdit(stepValue(row.key, value, dir))}
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Icon name={icon} size={16} color={dir < 0 && !canStepDown(row.key, value) ? c.foregroundMuted : c.foreground} />
    </Press>
  );
  return (
    <SettingRow label={row.key} mono wrapLabel error={errors.length ? errors.join("; ") : null}
      badge={<SourceBadge source={row.source} />} trailing={<MenuTrigger label={`More for ${row.key}`} onOpen={onMenu} />}
      note={edited ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>● edited</Text> : null}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], alignSelf: compact ? "stretch" : "flex-start" }}>
        <View role="group" accessibilityLabel={`${row.key}, min ${min}`} style={{ flexDirection: "row", alignItems: "center", height: size, borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
          {step("Decrease", "Minus", -1)}
          <Text accessibilityLiveRegion="polite" style={{ minWidth: 32, textAlign: "center", fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: ["tabular-nums"] }}>{stepText(value)}</Text>
          {step("Increase", "Plus", 1)}
        </View>
        <View style={compact ? { alignSelf: "stretch", flexBasis: "100%" } : undefined}>
          <Btn kind="secondary" label="Override for a while…" a11y={`Override ${row.key} for a while`} full={compact} onPress={onOverride} />
        </View>
      </View>
    </SettingRow>
  );
}

// The row menu: Change in profile, Override for a while, Reset to base, Explain. Wide opens from the ⋯ trigger; compact is a bottom sheet.
function RowMenu(p: { row: ConfigRow | null; anchor: Box | null; repo: string; view: ConfigView; toast: ToastApi; onClose(): void; onResetDone(key: string): void; onChanged(): void; onOverride(r: ConfigRow): void; onExplain(k: string): void; onEdit(k: string): void }) {
  const { c, compact } = useUi();
  const save = useRpc(profileSave);
  const release = useRpc(runtimeRelease);
  const flight = useFlight();
  const r = p.row;
  const resetId = r ? `reset:${r.key}` : "";
  const reset = async () => {
    if (!r) return;
    try {
      const ran = await flight.run(resetId, async () => {
        if (r.source.layer === "runtime" && r.source.id) await release({ repo: p.repo, id: r.source.id });
        else if (r.source.layer === "profile" && p.view.profile) await save({ repo: p.repo, name: p.view.profile, changes: { [r.key]: null } });
      });
      if (!ran) return;
      p.toast.show(`${r.key} reset`, { variant: "success" });
      p.onResetDone(r.key);
      p.onChanged();
    } catch (e) {
      p.toast.error(msg(e));
    }
  };
  const resettable = !!r && r.editable && (r.source.layer === "runtime" || (r.source.layer === "profile" && !!p.view.profile));
  const items = r ? (
    <>
      {r.editable ? (
        <>
          <PickRow label={`Change in profile${p.view.profile ? ` ${p.view.profile}` : ""}`} current={false} disabled={!p.view.profile} onPress={() => p.onEdit(r.key)} />
          <PickRow label="Override for a while…" current={false} onPress={() => p.onOverride(r)} />
          <PickRow label={r.source.layer === "runtime" ? "Remove the override" : "Reset to base"} current={false} disabled={!resettable || flight.busy(resetId)} onPress={() => void reset()} />
        </>
      ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted, padding: space[2] }}>Repository fact · .github/apm.example.yml</Text>}
      <PickRow label="Explain" current={false} onPress={() => p.onExplain(r.key)} />
    </>
  ) : null;
  if (!compact) return <AnchoredMenu anchor={r ? p.anchor : null} onClose={p.onClose} label={r ? `Actions for ${r.key}` : "Actions"}>{items}</AnchoredMenu>;
  return (
    <Sheet title={r?.key ?? "Value"} open={!!r} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[2] }}>{items}</Sheet>
  );
}

function ExplainSheet({ repo, k, onClose }: { repo: string; k: string | null; onClose(): void }) {
  const { c } = useUi();
  const explain = useRpc(configExplain);
  const q = useQuery({ queryKey: ["apm", "config", repo, "explain", k], queryFn: () => explain({ repo, key: k! }), enabled: !!k });
  const chain = q.data?.chain ?? [];
  return (
    <Sheet title={k ? `Explain ${k}` : "Explain"} open={!!k} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[2] }}>
      {q.error ? <InlineError text={msg(q.error)} /> : !q.data ? <Skeleton h={56} /> : !chain.length
        ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No layer sets it.</Text>
        : chain.map((s, i) => (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
            <Icon name={i === chain.length - 1 ? "Check" : "Minus"} size={14} color={i === chain.length - 1 ? c.foreground : c.foregroundMuted} />
            <SourceBadge source={s} />
            <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: s.replaced ? c.foregroundMuted : c.foreground, textDecorationLine: i < chain.length - 1 ? "line-through" : "none" }}>
              {s.replaced ? `(replaced by ${s.replaced})` : showValue(s.value)}
            </Text>
          </View>
        ))}
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>Layers: kit → repo → board settings → profile → override; the last one wins.</Text>
    </Sheet>
  );
}

/* ---------- Grants (Permissions group) ---------- */

function Grants({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const revoke = useRpc(grantRevoke);
  const flight = useFlight();
  const confirm = useConfirm(REVOKE_CONFIRM_MS);
  const sure = confirm.armed;
  if (!view.grants.length) return <SettingRow label="Grants"><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>None</Text></SettingRow>;
  return (
    <>
      {view.grants.map((g) => (
        <SettingRow key={g.id} label={`${g.role} may run`} wrapLabel badge={<SourceBadge source="grant" />}
          trailing={<Btn kind={sure === g.id ? "secondary" : "quiet"} label={sure === g.id ? "Confirm revoke" : "Revoke"} a11y={`Revoke ${g.role}: ${g.pattern}`}
            state={flight.busy(`revoke:${g.id}`) ? "busy" : undefined} disabled={flight.busy(`revoke:${g.id}`)}
            onPress={() => {
              if (confirm.press(g.id) !== "confirm") return;
              void flight.run(`revoke:${g.id}`, () => revoke({ repo, id: g.id })).then((ran) => { if (ran) { toast.show("Grant revoked", { variant: "success" }); onChanged(); } }, (e) => toast.error(msg(e)));
            }} />}
          note={<Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{[`by ${g.by}`, g.at.slice(0, 10), g.reason].filter(Boolean).join(" · ")}</Text>}>
          <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{g.pattern}</Text>
        </SettingRow>
      ))}
    </>
  );
}

/* ---------- Save (9.4.5) and override (9.4.6) dialogs ---------- */

// What was saved, kept when the dialog switches to its confirmed state: the edits are cleared and the config refetched by then.
type Saved = { k: string; a: unknown; b: unknown }[];

function SaveDialog(p: { open: boolean; repo: string; view: ConfigView; edits: Edits; toast: ToastApi; onClose(): void; onSaved(): void }) {
  const { c } = useUi();
  const save = useRpc(profileSave);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Saved | null>(null);
  const keys = Object.keys(p.edits);
  const errors = Object.fromEntries(keys.map((k) => [k, changeErrors(k, p.edits[k])]));
  const bad = keys.some((k) => errors[k].length);
  const name = p.view.profile ?? "";
  const rows: Saved = done ?? keys.map((k) => ({ k, a: valueAt(p.view.config, k), b: p.edits[k] === null ? undefined : p.edits[k] }));
  const submit = async () => {
    setBusy(true);
    setError(null);
    const snapshot = rows;
    try {
      await save({ repo: p.repo, name, changes: p.edits });
      p.toast.show(`Saved to ${name}`, { variant: "success" });
      setDone(snapshot);
      p.onSaved();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => { setDone(null); setError(null); p.onClose(); };
  return (
    <Sheet title={done ? `Saved to ${name}` : `Save ${keys.length} change${keys.length === 1 ? "" : "s"} to ${name}?`} open={p.open} onOpenChange={(o) => { if (!o) close(); }} contentContainerStyle={{ gap: space[3] }} footer={
      <>
        {error ? <InlineError text={`Not saved: ${error}`} onRetry={() => void submit()} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          {done ? <Btn kind="accent" label="Done" icon="Check" a11y="Close" onPress={close} /> : (
            <>
              <Btn kind="secondary" label="Cancel" a11y="Cancel" disabled={busy} onPress={close} />
              <Btn kind="accent" label={busy ? "Saving" : `Save to ${name}`} a11y={`Save to ${name}`} disabled={bad || busy || !keys.length} onPress={() => void submit()} />
            </>
          )}
        </View>
      </>
    }>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Applies within 30 s</Text>
      <View style={{ borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        {rows.map((r, i) => (
          <View key={r.k} style={{ paddingHorizontal: space[3], paddingVertical: space[2], gap: space[1], borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              <Text style={{ flex: 1, fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{r.k}</Text>
              {done ? <Icon name="Check" size={14} color={c.statusSuccess} /> : <SourceBadge source={{ layer: "profile", profile: name }} />}
            </View>
            <OldNew a={r.a} b={r.b} />
            {!done && errors[r.k]?.length ? <InlineError text={errors[r.k].join("; ")} /> : null}
          </View>
        ))}
      </View>
      {p.view.file ? <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{p.view.file}</Text> : null}
    </Sheet>
  );
}

const FOR_TEXT: Record<OverrideFor, string> = { "1h": "1 h", "2h": "2 h", tomorrow: "Until 09:00", custom: "Custom" };

type OverrideProps = { row: ConfigRow | null; initial?: unknown; repo: string; toast: ToastApi; onClose(): void; onDone(): void };

// The body mounts only while a row is set and remounts per row, so choice, custom, reason and error start fresh on each open.
function OverrideDialog(p: OverrideProps) {
  return p.row ? <OverrideBody key={p.row.key} {...p} row={p.row} /> : null;
}

function OverrideBody(p: OverrideProps & { row: ConfigRow }) {
  const { c } = useUi();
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
  const until = overrideUntil(choice, custom, now);
  const label = choice === "custom" ? (custom.trim() ? `Override for ${custom.trim()}` : "Override") : choice === "tomorrow" ? "Override until 09:00" : `Override for ${FOR_TEXT[choice]}`;
  const close = p.onClose;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await add({ repo: p.repo, key: r.key, value, for: overrideUntil(choice, custom, nowMs()), reason: reason.trim() });
      p.toast.show(`${r.key} overridden`, { variant: "success" });
      p.onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Override for a while" open onOpenChange={(o) => { if (!o) close(); }} contentContainerStyle={{ gap: space[3] }} footer={(
      <>
        {error ? <InlineError text={`Not overridden: ${error}`} onRetry={() => void submit()} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={close} />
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
          <TextInput key={`${r.key}:${start}`} defaultValue={start} onChangeText={setText} accessibilityLabel="New value" autoCapitalize="none" />
          {errors.length ? <InlineError text={errors.join("; ")} /> : null}
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>For</Text>
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", alignSelf: "flex-start", backgroundColor: c.surface2, borderRadius: radius.card, padding: optical }}>
            {OVERRIDE_FOR.map((f) => {
              const on = f === choice;
              return (
                <Pressable key={f} accessibilityRole="radio" aria-checked={on} onPress={() => setChoice(f)}
                  style={{ height: 28, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, justifyContent: "center", borderColor: on ? c.border : "transparent", backgroundColor: on ? c.surface0 : "transparent" }}>
                  <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{FOR_TEXT[f]}</Text>
                </Pressable>
              );
            })}
          </View>
          {choice === "custom" ? <TextInput defaultValue={custom} onChangeText={setCustom} placeholder="45m, 3h, 1d or 2026-12-07T18:00" autoCapitalize="none" accessibilityLabel="Custom duration" /> : null}
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Reason</Text>
          <TextInput defaultValue="" onChangeText={setReason} placeholder="land one at a time" accessibilityLabel="Reason" />
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>Expires back to {showValue(r.value)}</Text>
        </>
      )}
    </Sheet>
  );
}
