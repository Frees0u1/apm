// The APM panel's Settings tab (docs/design.md 9.4): the profile bar, the
// overrides strip, the effective config grouped with a source badge per value, the sticky save footer and its confirm
// dialog, and the override dialog. Writes go to a local profile or the runtime layer, never to a committed file.
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  changeErrors, CONFIG_GROUPS, configExplain, configGet, configRows, grantRevoke, OVERRIDE_FOR, overrideAdd, overrideUntil, parseValue, profileDiff, profileExport,
  profileNew, profileSave, profileUse, runtimeRelease, runtimeWhat, showValue, sourceBadge, untilText, valueAt,
  type ConfigGroup, type ConfigRow, type ConfigView, type OverrideFor, type RuntimeEntry, type Source,
} from "../shared/contracts";
import { Banner, Btn, IconButton, InlineError, MONO, msg, PickRow, Sheet, TABULAR, useUi, type PressState } from "./kit";
import { useRequests } from "./Requests";
import { nowMs, useNow } from "./useNow";

type Edits = Record<string, unknown>;
const KEY = (repo: string) => ["apm", "config", repo];

export function ApmSettingsTab({ repo, toast }: { repo: string; toast: ToastApi }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const get = useRpc(configGet);
  const q = useQuery({ queryKey: KEY(repo), queryFn: () => get({ repo }) });
  const [edits, setEdits] = useState<Edits>({});
  // Bumped when the edits are discarded or saved, so the value fields show the saved values again.
  const [gen, setGen] = useState(0);
  const clear = () => { setEdits({}); setGen((g) => g + 1); };
  const [group, setGroup] = useState<ConfigGroup | null>(null);
  const [review, setReview] = useState(false);
  const [menu, setMenu] = useState<ConfigRow | null>(null);
  const [overriding, setOverriding] = useState<ConfigRow | null>(null);
  const [explaining, setExplaining] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: KEY(repo) });
  const v = q.data;
  const rows = useMemo(() => (v ? configRows(v) : null), [v]);
  if (q.error && !v) return <View style={{ padding: compact ? 12 : 24 }}><Banner text={`Couldn't read the run settings of ${repo}: ${msg(q.error)}`} onRetry={() => void q.refetch()} /></View>;
  if (!v || !rows) return <View style={{ padding: compact ? 12 : 24, gap: 12 }}>{[0, 1, 2].map((i) => <View key={i} aria-busy style={{ height: 88, borderRadius: 12, backgroundColor: c.surface2 }} />)}</View>;
  const changed = Object.keys(edits);
  const groups = CONFIG_GROUPS.filter((g) => (rows.get(g)?.length ?? 0) > 0 || g === "Permissions");
  const shown = group ? [group] : groups;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? 12 : 24, paddingTop: 8, paddingBottom: 32 }}>
        <View style={{ width: "100%", maxWidth: 1120, alignSelf: "center", gap: 24 }}>
          <Text style={{ fontSize: 12, color: c.foregroundMuted }}>Run settings for {repo} on this machine · never written to the repository</Text>
          {v.errors.map((e) => <Banner key={e} text={e} />)}
          <Profiles view={v} toast={toast} onChanged={refresh} />
          <OverridesStrip repo={repo} view={v} toast={toast} onChanged={refresh} />
          <View style={{ flexDirection: compact ? "column" : "row", gap: 24, alignItems: "flex-start" }}>
            {compact ? null : (
              <View accessibilityRole="tablist" style={{ width: 208, gap: 2 }}>
                {[null, ...groups].map((g) => {
                  const on = g === group;
                  const n = g ? (rows.get(g) ?? []).filter((r) => r.source.layer === "runtime").length : 0;
                  return (
                    <Pressable key={g ?? "all"} accessibilityRole="tab" aria-selected={on} onPress={() => setGroup(g)}
                      style={(s) => ({ minHeight: 36, paddingHorizontal: 12, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 8,
                        backgroundColor: on ? c.surface2 : (s as PressState).hovered ? c.surface1 : "transparent" })}>
                      <Text style={{ flex: 1, fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{g ?? "All groups"}</Text>
                      {n ? <Text style={{ fontSize: 12, fontWeight: "500", color: c.statusWarning }}>{n} override{n === 1 ? "" : "s"}</Text> : g === "From the repository" ? <Text style={{ fontSize: 12, color: c.foregroundMuted }}>read-only</Text> : null}
                    </Pressable>
                  );
                })}
              </View>
            )}
            <View style={{ flex: 1, alignSelf: "stretch", gap: 24, minWidth: 0 }}>
              {shown.map((g) => (
                <View key={g} style={{ gap: 8 }}>
                  <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{g}{g === "From the repository" ? <Text style={{ fontWeight: "500", color: c.foregroundMuted }}>  · change by PR</Text> : null}</Text>
                  <View style={{ backgroundColor: c.surface1, borderRadius: 12, borderWidth: 1, borderColor: c.border, overflow: "hidden" }}>
                    {g === "Permissions" ? <Grants repo={repo} view={v} toast={toast} onChanged={refresh} /> : null}
                    {(rows.get(g) ?? []).map((r, i) => (
                      <ValueRow key={r.key} row={r} gen={gen} first={i === 0 && g !== "Permissions"} edit={r.key in edits ? edits[r.key] : undefined}
                        onEdit={(val) => setEdits((e) => {
                          const next = { ...e };
                          if (JSON.stringify(val) === JSON.stringify(r.value)) delete next[r.key];
                          else next[r.key] = val;
                          return next;
                        })}
                        onMenu={() => setMenu(r)} />
                    ))}
                  </View>
                </View>
              ))}
            </View>
          </View>
        </View>
      </ScrollView>
      {changed.length ? (
        <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: compact ? 12 : 24, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{changed.length} change{changed.length === 1 ? "" : "s"} to {v.profile ?? "no profile"}</Text>
            {compact ? null : <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted }}>{changed.join(" · ")}</Text>}
          </View>
          <Btn kind="quiet" label="Discard" a11y="Discard the changes" onPress={clear} />
          <Btn kind="accent" label="Review and save" a11y="Review and save the changes" disabled={!v.profile} onPress={() => setReview(true)} />
        </View>
      ) : null}
      <SaveDialog open={review} repo={repo} view={v} edits={edits} toast={toast} onClose={() => setReview(false)} onSaved={() => { clear(); setReview(false); void refresh(); }} />
      <RowMenu row={menu} repo={repo} view={v} toast={toast} onClose={() => setMenu(null)} onChanged={refresh}
        onOverride={(r) => { setMenu(null); setOverriding(r); }} onExplain={(k) => { setMenu(null); setExplaining(k); }}
        onEdit={() => setMenu(null)} />
      <OverrideDialog row={overriding} repo={repo} toast={toast} onClose={() => setOverriding(null)} onDone={() => { setOverriding(null); void refresh(); }} />
      <ExplainSheet repo={repo} k={explaining} onClose={() => setExplaining(null)} />
    </View>
  );
}

/* ---------- Badges ---------- */

// The source badge (9.4.1): 12/500 on surface2, radius 4; an override has a statusWarning 1px outline.
export function SourceBadge({ source }: { source: Source | "grant" }) {
  const { c } = useUi();
  const b = sourceBadge(source, useNow());
  return (
    <View accessibilityLabel={`Source: ${b.text}`} style={{ alignSelf: "flex-start", height: 20, paddingHorizontal: 6, borderRadius: 4, justifyContent: "center", backgroundColor: c.surface2, borderWidth: 1, borderColor: b.kind === "override" ? c.statusWarning : "transparent" }}>
      <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "500", color: b.kind === "override" ? c.statusWarning : b.kind === "kit" || b.kind === "repo" ? c.foregroundMuted : c.foreground }}>{b.text}</Text>
    </View>
  );
}

/* ---------- Profile bar (9.4.2) ---------- */

function Profiles({ view, toast, onChanged }: { view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c, compact } = useUi();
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
  const locals = view.profiles.filter((p) => p.kind === "local");
  const templates = view.profiles.filter((p) => p.kind === "template");
  const ask = (name: string) => {
    setSwitching(name);
    setPreview(null);
    if (view.profile) diff({ repo: view.repo, a: view.profile, b: name }).then((d) => setPreview({ diff: d.diff }), (e) => setPreview({ error: msg(e) }));
    else setPreview({ diff: [] });
  };
  const doSwitch = async () => {
    if (!switching) return;
    setBusy(true);
    try {
      await switchProfile({ repo: view.repo, name: switching });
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
  const card = (p: (typeof view.profiles)[number]) => {
    const name = p.name.replace(/^repo:/, "");
    const tpl = p.kind === "template";
    return (
      <View key={p.name} style={{ flexBasis: 220, flexGrow: 1, maxWidth: compact ? undefined : 270, padding: 16, gap: 8, borderRadius: 12, borderWidth: 1, borderColor: p.active ? c.accent : c.border, backgroundColor: c.surface1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, fontWeight: "600", color: c.foreground }}>{name}</Text>
          {p.active ? <><Icon name="Check" size={14} color={c.statusSuccess} /><Text style={{ fontSize: 12, fontWeight: "500", color: c.statusSuccess }}>Active</Text></> : null}
        </View>
        <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted }}>{tpl ? `repo template · ${p.file.split("/").slice(-1)[0]}` : "local profile"}</Text>
        {p.active ? null : tpl
          ? <Btn kind="secondary" label="Create from template" a11y={`Create a local profile from the template ${name}`} onPress={() => setCreating(p.name)} />
          : <Btn kind="secondary" label="Switch" a11y={`Switch to ${name}`} onPress={() => ask(name)} />}
      </View>
    );
  };
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>Profiles</Text>
        <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{view.profiles.length}</Text>
        <View style={{ flex: 1 }} />
        {view.profile ? <Btn kind="quiet" label="Diff" a11y="Compare the active profile with another" onPress={() => setDiffing(true)} /> : null}
        <Btn kind="secondary" label="New profile" a11y="New profile" onPress={() => setCreating(null)} />
        {view.profile && !compact ? <Btn kind="secondary" label="Suggest as template" a11y="Suggest the active profile as a template, by a request" onPress={() => void suggest()} /> : null}
      </View>
      {compact ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Profile: ${view.profile ?? "none"}. Switch`} onPress={() => setPicking(true)}
          style={{ minHeight: 44, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="SlidersHorizontal" size={14} color={c.foregroundMuted} />
          <Text style={{ flex: 1, fontSize: 14, fontWeight: "600", color: c.foreground }}>{view.profile ?? "No active profile"}</Text>
          <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
        </Pressable>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>{[...locals, ...templates].map(card)}</View>
      )}
      {!view.profile ? <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No active profile: create one from a template, then switch to it. Until then the repository config and kit defaults apply.</Text> : null}
      <Sheet title="Profile" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: 8 }}>
        {locals.map((p) => <PickRow key={p.name} label={p.name} current={p.active} onPress={() => { setPicking(false); ask(p.name); }} />)}
        {templates.map((p) => <PickRow key={p.name} label={`${p.name.replace(/^repo:/, "")} (template)`} current={false} onPress={() => { setPicking(false); setCreating(p.name); }} />)}
        <PickRow label="Suggest the active profile as a template" current={false} disabled={!view.profile} onPress={() => { setPicking(false); void suggest(); }} />
      </Sheet>
      <Sheet title={switching ? `Switch to ${switching}?` : "Switch profile"} open={!!switching} onOpenChange={(o) => { if (!o) setSwitching(null); }} contentContainerStyle={{ gap: 12 }}>
        <Text style={{ fontSize: 13, color: c.foregroundMuted }}>It takes effect at the engine's next tick (within 30 s). Running agents keep their current settings.</Text>
        {!preview ? <View style={{ height: 48, borderRadius: 8, backgroundColor: c.surface2 }} /> : "error" in preview ? <InlineError text={`Couldn't compare: ${preview.error}`} /> : <DiffList diff={preview.diff} a={view.profile ?? "now"} b={switching ?? ""} />}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={() => setSwitching(null)} />
          <Btn kind="accent" label={`Switch to ${switching ?? ""}`} a11y={`Switch to ${switching}`} disabled={busy} onPress={() => void doSwitch()} />
        </View>
      </Sheet>
      <NewProfile open={creating !== false} from={creating || null} view={view} toast={toast} onClose={() => setCreating(false)} onDone={() => { setCreating(false); onChanged(); }} />
      <DiffSheet open={diffing} view={view} onClose={() => setDiffing(false)} />
    </View>
  );
}

function DiffList({ diff, a, b }: { diff: { key: string; a?: unknown; b?: unknown }[]; a: string; b: string }) {
  const { c } = useUi();
  if (!diff.length) return <Text style={{ fontSize: 13, color: c.foregroundMuted }}>{a} and {b} set the same values.</Text>;
  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      {diff.map((d, i) => (
        <View key={d.key} style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4, borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{d.key}</Text>
          <OldNew a={d.a} b={d.b} />
        </View>
      ))}
    </View>
  );
}
function OldNew({ a, b }: { a?: unknown; b?: unknown }) {
  const { c } = useUi();
  const cell = (v: unknown, strong: boolean) => (
    <Text selectable style={{ fontFamily: MONO, fontSize: 12, color: strong ? c.foreground : c.foregroundMuted, backgroundColor: c.surface2, borderRadius: 4, paddingHorizontal: 4 }}>{v === undefined ? "(unset)" : showValue(v)}</Text>
  );
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>{cell(a, false)}<Icon name="ArrowRight" size={12} color={c.foregroundMuted} />{cell(b, true)}</View>;
}

function DiffSheet({ open, view, onClose }: { open: boolean; view: ConfigView; onClose(): void }) {
  const { c } = useUi();
  const diff = useRpc(profileDiff);
  const [b, setB] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["apm", "config", view.repo, "diff", view.profile, b], queryFn: () => diff({ repo: view.repo, a: view.profile!, ...(b ? { b } : {}) }), enabled: open && !!view.profile });
  const others = view.profiles.filter((p) => !p.active);
  return (
    <Sheet title={`Diff ${view.profile ?? ""}`} open={open} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {[{ name: null as string | null, label: "with what is in effect" }, ...others.map((p) => ({ name: p.name, label: p.name }))].map((o) => {
          const on = o.name === b;
          return (
            <Pressable key={o.name ?? "now"} accessibilityRole="radio" aria-checked={on} onPress={() => setB(o.name)}
              style={{ height: 32, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, justifyContent: "center", borderColor: on ? c.foreground : c.border, backgroundColor: on ? c.surface2 : c.surface0 }}>
              <Text style={{ fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {q.error ? <InlineError text={msg(q.error)} onRetry={() => void q.refetch()} /> : !q.data ? <View style={{ height: 48, borderRadius: 8, backgroundColor: c.surface2 }} /> : <DiffList diff={q.data.diff} a={q.data.a} b={q.data.b} />}
    </Sheet>
  );
}

function NewProfile({ open, from, view, toast, onClose, onDone }: { open: boolean; from: string | null; view: ConfigView; toast: ToastApi; onClose(): void; onDone(): void }) {
  const { c } = useUi();
  const create = useRpc(profileNew);
  const [name, setName] = useState("");
  const [src, setSrc] = useState<string | null>(from);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = open ? src ?? from : null;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await create({ repo: view.repo, name: name.trim(), ...(base ? { from: base } : {}) });
      toast.show(`Created ${name.trim()}`, { variant: "success" });
      setName("");
      onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="New profile" open={open} onOpenChange={(o) => { if (!o) { setSrc(null); onClose(); } }} contentContainerStyle={{ gap: 12 }}>
      <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted }}>Name</Text>
      <TextInput key={`${open}`} defaultValue="" onChangeText={setName} placeholder="claude-only" autoCapitalize="none" accessibilityLabel="Profile name" />
      <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted }}>Start from</Text>
      <View style={{ gap: 0 }}>
        <PickRow label="Empty" current={!base} onPress={() => setSrc(null)} />
        {view.profiles.map((p) => <PickRow key={p.name} label={p.kind === "template" ? `${p.name.replace(/^repo:/, "")} (template)` : p.name} current={base === p.name} onPress={() => setSrc(p.name)} />)}
      </View>
      {error ? <InlineError text={error} /> : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={onClose} />
        <Btn kind="accent" label="Create" a11y="Create the profile" disabled={busy || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name.trim())} onPress={() => void submit()} />
      </View>
    </Sheet>
  );
}

/* ---------- Overrides strip (9.4.3) ---------- */

function OverridesStrip({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const release = useRpc(runtimeRelease);
  const now = useNow();
  const entries: RuntimeEntry[] = Object.entries(view.sources)
    .filter(([, s]) => s.layer === "runtime" && s.id)
    .map(([key, s]) => ({ id: s.id!, kind: "override" as const, at: "", by: s.by ?? "", reason: s.reason, until: s.until, key, value: valueAt(view.config, key) }));
  if (!entries.length) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>Overrides</Text>
      {entries.map((e) => (
        <View key={e.id} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 8, borderRadius: 6, borderWidth: 1, borderColor: c.statusWarning, backgroundColor: c.surface1 }}>
          <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "500", color: c.foreground }}>{[runtimeWhat(e), untilText(e.until, now), `by ${e.by}`, e.reason].filter(Boolean).join(" · ")}</Text>
          <IconButton icon="X" label={`Remove the override of ${e.key}`} onPress={() => void release({ repo, id: e.id }).then(() => { toast.show("Override removed", { variant: "success" }); onChanged(); }, (err) => toast.error(msg(err)))} />
        </View>
      ))}
    </View>
  );
}

/* ---------- Value rows (9.4.4) ---------- */

function ValueRow({ row, gen, first, edit, onEdit, onMenu }: { row: ConfigRow; gen: number; first: boolean; edit: unknown; onEdit(v: unknown): void; onMenu(): void }) {
  const { c, compact } = useUi();
  const edited = edit !== undefined;
  const value = edited ? edit : row.value;
  const bool = typeof row.value === "boolean";
  const mono = typeof value !== "string";
  const errors = edited ? changeErrors(row.key, value) : [];
  const control: ReactNode = !row.editable ? (
    <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: 12, color: c.foreground }}>{showValue(row.value)}</Text>
  ) : bool ? (
    <Pressable accessibilityRole="switch" aria-checked={value === true} accessibilityState={{ checked: value === true }} accessibilityLabel={row.key} onPress={() => onEdit(!value)} hitSlop={8}
      style={{ width: 36, height: 20, borderRadius: 10, padding: 2, backgroundColor: value ? c.foreground : c.surface2, borderWidth: 1, borderColor: c.border, alignItems: value ? "flex-end" : "flex-start" }}>
      <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: c.surface0 }} />
    </Pressable>
  ) : (
    <TextInput key={`${gen}:${showValue(row.value)}`} defaultValue={showValue(value)} accessibilityLabel={row.key} autoCapitalize="none"
      onChangeText={(t) => onEdit(parseValue(t, row.key))}
      style={{ minHeight: 32, minWidth: compact ? undefined : 200, fontSize: 13, fontFamily: mono ? MONO : undefined }} />
  );
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 8, borderTopWidth: first ? 0 : 1, borderColor: c.border, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
      <View style={{ flex: compact ? undefined : 2, minWidth: 0, gap: 2 }}>
        <Text selectable style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{row.key}</Text>
        {row.doc ? <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{row.doc}</Text> : null}
      </View>
      <View style={{ flex: compact ? undefined : 2, gap: 4, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ flexShrink: 1 }}>{control}</View>
          {edited ? <><View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.foreground }} /><Text style={{ fontSize: 12, fontWeight: "500", color: c.foreground }}>edited</Text></> : null}
        </View>
        {errors.length ? <InlineError text={errors.join("; ")} /> : null}
        {compact ? <SourceBadge source={row.source} /> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, justifyContent: "flex-end", position: compact ? "absolute" : "relative", right: compact ? 8 : undefined, top: compact ? 8 : undefined }}>
        {compact ? null : <SourceBadge source={row.source} />}
        <IconButton icon="Ellipsis" label={`More for ${row.key}`} onPress={onMenu} />
      </View>
    </View>
  );
}

// The row menu: Change in profile, Override for a while, Reset to base, Explain.
function RowMenu(p: { row: ConfigRow | null; repo: string; view: ConfigView; toast: ToastApi; onClose(): void; onChanged(): void; onOverride(r: ConfigRow): void; onExplain(k: string): void; onEdit(): void }) {
  const { c } = useUi();
  const save = useRpc(profileSave);
  const release = useRpc(runtimeRelease);
  const r = p.row;
  const reset = async () => {
    if (!r) return;
    try {
      if (r.source.layer === "runtime" && r.source.id) await release({ repo: p.repo, id: r.source.id });
      else if (r.source.layer === "profile" && p.view.profile) await save({ repo: p.repo, name: p.view.profile, changes: { [r.key]: null } });
      p.toast.show(`${r.key} reset`, { variant: "success" });
      p.onClose();
      p.onChanged();
    } catch (e) {
      p.toast.error(msg(e));
    }
  };
  const resettable = !!r && r.editable && (r.source.layer === "runtime" || (r.source.layer === "profile" && !!p.view.profile));
  return (
    <Sheet title={r?.key ?? "Value"} open={!!r} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: 8 }}>
      {r ? (
        <>
          {r.editable ? (
            <>
              <PickRow label={`Change in profile${p.view.profile ? ` ${p.view.profile}` : ""}`} current={false} disabled={!p.view.profile} onPress={p.onEdit} />
              <PickRow label="Override for a while…" current={false} onPress={() => p.onOverride(r)} />
              <PickRow label={r.source.layer === "runtime" ? "Remove the override" : "Reset to base"} current={false} disabled={!resettable} onPress={() => void reset()} />
            </>
          ) : <Text style={{ fontSize: 13, color: c.foregroundMuted, padding: 8 }}>A repository fact: change it in .github/apm.example.yml by PR.</Text>}
          <PickRow label="Explain" current={false} onPress={() => p.onExplain(r.key)} />
        </>
      ) : null}
    </Sheet>
  );
}

function ExplainSheet({ repo, k, onClose }: { repo: string; k: string | null; onClose(): void }) {
  const { c } = useUi();
  const explain = useRpc(configExplain);
  const q = useQuery({ queryKey: ["apm", "config", repo, "explain", k], queryFn: () => explain({ repo, key: k! }), enabled: !!k });
  const chain = q.data?.chain ?? [];
  return (
    <Sheet title={k ? `Explain ${k}` : "Explain"} open={!!k} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: 8 }}>
      {q.error ? <InlineError text={msg(q.error)} /> : !q.data ? <View style={{ height: 48, borderRadius: 8, backgroundColor: c.surface2 }} /> : !chain.length
        ? <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No layer sets it.</Text>
        : chain.map((s, i) => (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name={i === chain.length - 1 ? "Check" : "Minus"} size={14} color={i === chain.length - 1 ? c.foreground : c.foregroundMuted} />
            <SourceBadge source={s} />
            <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: 12, color: s.replaced ? c.foregroundMuted : c.foreground, textDecorationLine: i < chain.length - 1 ? "line-through" : "none" }}>
              {s.replaced ? `(replaced by ${s.replaced})` : showValue(s.value)}
            </Text>
          </View>
        ))}
      <Text style={{ fontSize: 12, color: c.foregroundMuted }}>Layers: kit → repo → profile → override; the last one wins.</Text>
    </Sheet>
  );
}

/* ---------- Grants (Permissions group) ---------- */

function Grants({ repo, view, toast, onChanged }: { repo: string; view: ConfigView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const revoke = useRpc(grantRevoke);
  const [sure, setSure] = useState<string | null>(null);
  if (!view.grants.length) return <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}><Text style={{ fontSize: 12, color: c.foregroundMuted }}>No grants. "Always allow" on a permission request adds one, applied under every profile.</Text></View>;
  return (
    <>
      {view.grants.map((g, i) => (
        <View key={g.id} style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 8, borderTopWidth: i ? 1 : 0, borderColor: c.border, flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{g.role} may run <Text style={{ fontFamily: MONO, fontSize: 12 }}>{g.pattern}</Text></Text>
            <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{[`by ${g.by}`, g.at.slice(0, 10), g.reason].filter(Boolean).join(" · ")}</Text>
          </View>
          <SourceBadge source="grant" />
          <Btn kind={sure === g.id ? "secondary" : "quiet"} label={sure === g.id ? "Confirm revoke" : "Revoke"} a11y={`Revoke ${g.role}: ${g.pattern}`}
            onPress={() => {
              if (sure !== g.id) return setSure(g.id);
              setSure(null);
              void revoke({ repo, id: g.id }).then(() => { toast.show("Grant revoked", { variant: "success" }); onChanged(); }, (e) => toast.error(msg(e)));
            }} />
        </View>
      ))}
    </>
  );
}

/* ---------- Save (9.4.5) and override (9.4.6) dialogs ---------- */

function SaveDialog(p: { open: boolean; repo: string; view: ConfigView; edits: Edits; toast: ToastApi; onClose(): void; onSaved(): void }) {
  const { c } = useUi();
  const save = useRpc(profileSave);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keys = Object.keys(p.edits);
  const errors = Object.fromEntries(keys.map((k) => [k, changeErrors(k, p.edits[k])]));
  const bad = keys.some((k) => errors[k].length);
  const name = p.view.profile ?? "";
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await save({ repo: p.repo, name, changes: p.edits });
      p.toast.show(`Saved to ${name}`, { variant: "success" });
      p.onSaved();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title={`Save ${keys.length} change${keys.length === 1 ? "" : "s"} to ${name}?`} open={p.open} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ gap: 12 }}>
      <Text style={{ fontSize: 13, color: c.foregroundMuted }}>They take effect at the engine's next tick (within 30 s). Running agents keep their current settings.</Text>
      <View style={{ borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        {keys.map((k, i) => (
          <View key={k} style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4, borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: c.foreground }}>{k}</Text>
              <SourceBadge source={{ layer: "profile", profile: name }} />
            </View>
            <OldNew a={valueAt(p.view.config, k)} b={p.edits[k] === null ? undefined : p.edits[k]} />
            {errors[k].length ? <InlineError text={errors[k].join("; ")} /> : null}
          </View>
        ))}
      </View>
      {p.view.file ? <Text selectable style={{ fontSize: 12, color: c.foregroundMuted }}>Saved to {p.view.file} · recorded with your GitHub login in events.jsonl</Text> : null}
      {error ? <InlineError text={`Not saved: ${error}`} onRetry={() => void submit()} /> : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={p.onClose} />
        <Btn kind="accent" label={`Save to ${name}`} a11y={`Save to ${name}`} disabled={bad || busy || !keys.length} onPress={() => void submit()} />
      </View>
    </Sheet>
  );
}

const FOR_TEXT: Record<OverrideFor, string> = { "1h": "1 h", "2h": "2 h", tomorrow: "Until 09:00", custom: "Custom" };

function OverrideDialog(p: { row: ConfigRow | null; repo: string; toast: ToastApi; onClose(): void; onDone(): void }) {
  const { c } = useUi();
  const add = useRpc(overrideAdd);
  const [text, setText] = useState<string | null>(null);
  const [choice, setChoice] = useState<OverrideFor>("2h");
  const [custom, setCustom] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const r = p.row;
  const value = r ? parseValue(text ?? showValue(r.value), r.key) : null;
  const errors = r ? changeErrors(r.key, value) : [];
  const now = useNow();
  const until = overrideUntil(choice, custom, now);
  const label = choice === "custom" ? (custom.trim() ? `Override for ${custom.trim()}` : "Override") : choice === "tomorrow" ? "Override until 09:00" : `Override for ${FOR_TEXT[choice]}`;
  const close = () => { setText(null); setReason(""); setError(null); p.onClose(); };
  const submit = async () => {
    if (!r) return;
    setBusy(true);
    setError(null);
    try {
      await add({ repo: p.repo, key: r.key, value, for: overrideUntil(choice, custom, nowMs()), reason: reason.trim() });
      p.toast.show(`${r.key} overridden`, { variant: "success" });
      setText(null);
      setReason("");
      p.onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet title="Override for a while" open={!!r} onOpenChange={(o) => { if (!o) close(); }} contentContainerStyle={{ gap: 12 }}>
      {r ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ fontFamily: MONO, fontSize: 12, color: c.foreground }}>{r.key}</Text>
            <Text style={{ fontSize: 13, color: c.foregroundMuted }}>{showValue(r.value)}</Text>
            <Icon name="ArrowRight" size={12} color={c.foregroundMuted} />
          </View>
          <TextInput defaultValue={showValue(r.value)} onChangeText={setText} accessibilityLabel="New value" autoCapitalize="none" />
          {errors.length ? <InlineError text={errors.join("; ")} /> : null}
          <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted }}>For</Text>
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", alignSelf: "flex-start", backgroundColor: c.surface2, borderRadius: 8, padding: 2 }}>
            {OVERRIDE_FOR.map((f) => {
              const on = f === choice;
              return (
                <Pressable key={f} accessibilityRole="radio" aria-checked={on} onPress={() => setChoice(f)}
                  style={{ height: 28, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1, justifyContent: "center", borderColor: on ? c.border : "transparent", backgroundColor: on ? c.surface0 : "transparent" }}>
                  <Text style={{ fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{FOR_TEXT[f]}</Text>
                </Pressable>
              );
            })}
          </View>
          {choice === "custom" ? <TextInput defaultValue={custom} onChangeText={setCustom} placeholder="45m, 3h, 1d or 2026-12-07T18:00" autoCapitalize="none" accessibilityLabel="Custom duration" /> : null}
          <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted }}>Reason</Text>
          <TextInput defaultValue="" onChangeText={setReason} placeholder="land one at a time" accessibilityLabel="Reason" />
          <Text style={{ fontSize: 12, color: c.foregroundMuted }}>Writes a runtime entry, not the profile. When it expires, the profile value ({showValue(r.value)}) comes back.</Text>
          {error ? <InlineError text={`Not overridden: ${error}`} onRetry={() => void submit()} /> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={close} />
            <Btn kind="accent" label={label} a11y={label} disabled={busy || !!errors.length || !reason.trim() || !until} onPress={() => void submit()} />
          </View>
        </>
      ) : null}
    </Sheet>
  );
}
