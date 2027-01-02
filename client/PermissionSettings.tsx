// The permission settings panel (Permissions group of the APM configuration page): for one role at a time, the Allow, Ask and Deny
// lists in the order the broker checks them. A user entry can be added, edited and removed; every other row is read-only.
// Before a new entry is saved, the Add sheet shows how many requests of the last 7 days it would match (`permissions replay`).
import { useRpc } from "@getpaseo/plugin/client";
import { type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { permissionEntryAdd, permissionEntryEdit, permissionEntryRemove, permissionReplay, PERMISSION_DECISIONS, repoFileOf, type ConfigView, type PermissionDecision, type PermissionEntry, type PermissionEntryInput, type PermissionView, type ReplayPreview } from "../shared/contracts";
import { localDate, localDateTime } from "../shared/time-zone.mjs";
import { useT, type MessageKey } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Btn, InlineError, msg, SettingInput, Sheet, useUi } from "./kit";
import { addInput, canSave, choices, editChanges, emptyForm, formErrors, formOf, groupRules, limits, localCommandBare, patchForm, previewable, byOwner, appliesToAll, kitCount, runtimeExpiry, writableOwner, type Expiry, type Form, type PanelRow } from "./permission-settings";
import { createRequestGuard } from "./requestGuard";
import { optical, radius, space, type } from "./tokens";
import { useConfirm } from "./useConfirm";
import { REVOKE_CONFIRM_MS } from "./apm-config-actions";

const LIST_TITLE: Record<PermissionDecision, MessageKey> = { allow: "settings.perm.allow", ask: "settings.perm.ask", deny: "settings.perm.deny" };
const DECISION_TEXT: Record<PermissionDecision, MessageKey> = { allow: "settings.perm.d.allow", ask: "settings.perm.d.ask", deny: "settings.perm.d.deny" };
const OWNER_TEXT = {
  repo: "settings.perm.repository", local: "settings.perm.machine", runtime: "settings.perm.temporary",
  kit: "settings.perm.layer.kit", unknown: "settings.perm.unavailable",
} as const;
// A runtime override's `until` in the row note is an ISO instant or a label; only an instant moves to the board zone.
const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d/;
const EXPIRY_TEXT: Record<Exclude<Expiry, "keep">, MessageKey> = { none: "settings.perm.expiryNone", "1h": "settings.perm.expiry1h", "1d": "settings.perm.expiry1d", "7d": "settings.perm.expiry7d" };
const PREVIEW_DELAY_MS = 400;

export function PermissionSettings({ repo, view, perm, toast, onChanged }: { repo: string; view: ConfigView; perm: PermissionView; toast: ToastApi; onChanged(): void }) {
  const { c } = useUi();
  const t = useT();
  const remove = useRpc(permissionEntryRemove);
  const lists = useMemo(() => perm.permissionRules ?? [], [perm.permissionRules]);
  const entries = useMemo(() => perm.permissionEntries ?? [], [perm.permissionEntries]);
  const [role, setRole] = useState(() => lists.find((l) => l.role === "implementer")?.role ?? lists[0]?.role ?? "implementer");
  const [showBuiltIn, setShowBuiltIn] = useState(false);
  const [sheet, setSheet] = useState<{ entry: PermissionEntry | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const confirm = useConfirm(REVOKE_CONFIRM_MS);
  const current = lists.find((l) => l.role === role) ?? lists[0];
  const grouped = useMemo(() => (current ? groupRules(current, entries, view.profile) : null), [current, entries, view.profile]);
  if (!current || !grouped) return null;
  const roleText = (r: string) => (r === "*" ? t("settings.perm.allRoles") : r);
  const drop = (e: PermissionEntry) => {
    if (confirm.press(e.id) !== "confirm") return;
    setBusy(e.id);
    remove({ repo, id: e.id }).then(() => { toast.show(t("settings.perm.removed"), { variant: "success" }); onChanged(); }, (err) => toast.error(msg(err))).finally(() => setBusy(null));
  };
  const hidden = kitCount(grouped);
  return (
    <View style={{ gap: space[3], paddingVertical: space[3] }}>
      <View accessibilityRole="radiogroup" accessibilityLabel={t("settings.perm.roles")} style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.card, padding: optical, alignSelf: "flex-start", marginHorizontal: space[3] }}>
        {lists.map((l) => <Chip key={l.role} on={l.role === current.role} label={l.role} onPress={() => { setRole(l.role); confirm.clear(); }} />)}
      </View>
      {PERMISSION_DECISIONS.map((d) => {

        return (
          <View key={d} style={{ gap: space[1] }}>
            <Text accessibilityRole="header" style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, paddingHorizontal: space[3] }}>{t(LIST_TITLE[d], { n: grouped[d].length })}</Text>
            {byOwner(grouped[d]).map(({ owner, rows }) => (
              <View key={owner} style={{ gap: space[1], paddingHorizontal: space[3] }}>
                <Text accessibilityRole="header" style={{ color: c.foregroundMuted, fontSize: type.meta.fontSize }}>
                  {t(OWNER_TEXT[owner])} · {rows.length}
                </Text>
                {owner === "repo" ? <Text style={{ color: c.foregroundMuted }}>{t("settings.perm.shared")}</Text> : null}
                {owner !== "kit" || showBuiltIn ? rows.map((r) => (
                  <RuleLine key={r.row.order} item={r} writable={writableOwner(owner)} expiry={runtimeExpiry(r.row)} decision={d} roleText={roleText} busyId={busy} armed={confirm.armed === r.entry?.id}
                    onEdit={(e) => setSheet({ entry: e })} onRemove={drop} />
                )) : null}
              </View>
            ))}
            {!grouped[d].length ? <Text style={{ color: c.foregroundMuted, paddingHorizontal: space[3] }}>{t("settings.perm.empty")}</Text> : null}
          </View>
        );
      })}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingHorizontal: space[3] }}>
        <Btn kind="secondary" icon="Plus" label={t("settings.perm.add")} a11y={t("settings.perm.add")} onPress={() => setSheet({ entry: null })} />
        {hidden ? <Btn kind="quiet" label={showBuiltIn ? t("settings.perm.hideBuiltIn") : t("settings.perm.showBuiltIn", { n: hidden })} a11y={showBuiltIn ? t("settings.perm.hideBuiltIn") : t("settings.perm.showBuiltIn", { n: hidden })} expanded={showBuiltIn} onPress={() => setShowBuiltIn((v) => !v)} /> : null}
      </View>
      {sheet ? <EntrySheet key={sheet.entry?.id ?? "new"} repo={repo} file={repoFileOf(view)} role={current.role} entry={sheet.entry} toast={toast} onClose={() => setSheet(null)} onDone={() => { setSheet(null); onChanged(); }} /> : null}
    </View>
  );
}

// A radio chip: the role tabs and the choice groups of the entry sheet, and the editor of a permission card (client/NeedsYou.tsx).
export function Chip({ on, label, onPress, disabled }: { on: boolean; label: string; onPress(): void; disabled?: boolean }) {
  const { c } = useUi();
  return (
    <Pressable accessibilityRole="radio" accessibilityLabel={label} aria-checked={on} accessibilityState={{ checked: on, disabled: !!disabled }} disabled={disabled} onPress={onPress}
      style={{ height: 28, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, justifyContent: "center", opacity: disabled ? 0.4 : 1, borderColor: on ? c.border : "transparent", backgroundColor: on ? c.surface0 : "transparent" }}>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{label}</Text>
    </Pressable>
  );
}

// While any remove runs, no row can start another one: a second confirm on a row whose remove is still running would send it twice.
function RuleLine({ item, writable, expiry, decision, roleText, busyId, armed, onEdit, onRemove }: { item: PanelRow; writable: boolean; expiry?: string; decision: PermissionDecision; roleText(r: string): string; busyId: string | null; armed: boolean; onEdit(e: PermissionEntry): void; onRemove(e: PermissionEntry): void }) {
  const { c } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const { row, entry } = item;
  const decisionText = t(DECISION_TEXT[decision]);
  const [expanded, setExpanded] = useState(false);
  const unavailable = t("settings.perm.unavailable");
  const expiryText = expiry && ISO_INSTANT.test(expiry) ? localDateTime(expiry, timeZone) : expiry;
  const allRoles = appliesToAll(item);
  const who = entry ? roleText(entry.role) : "";
  const runtimeNote = row.source === "runtime" ? t("settings.perm.until", { time: expiryText ?? unavailable }) : row.note;
  const note = entry ? [entry.reason, entry.until ? `→ ${localDateTime(entry.until, timeZone)}` : null, entry.by].filter(Boolean).join(" · ") : runtimeNote;
  return (
    <View style={{ gap: space[1], paddingVertical: space[2] }}>
      <Pressable style={{ minWidth: 0 }} accessibilityRole="button" accessibilityLabel={row.pattern} accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)}>
        <Text style={{ color: c.foreground, fontSize: type.body.fontSize }}>{expanded ? "▾" : "▸"} {row.pattern}</Text>
        {allRoles ? <Text style={{ color: c.foregroundMuted }}>{roleText("*")}</Text> : null}
        {note ? <Text style={{ color: c.foregroundMuted }}>{note}</Text> : null}
        {expanded ? <Text style={{ color: c.foregroundMuted }}>
          #{row.order} · {row.source || unavailable} · {row.layer}{"\n"}{row.file || unavailable}
          {row.note && row.note !== note ? `\n${row.note}` : null}
        </Text> : null}
      </Pressable>
      {writable ? <EntryActions entry={entry} pattern={row.pattern} decisionText={decisionText} who={who} busyId={busyId} armed={armed} onEdit={onEdit} onRemove={onRemove} /> : null}
    </View>
  );
}

// Edit and Remove of one local entry. While any remove runs, no row can start another one.
function EntryActions({ entry, pattern, decisionText, who, busyId, armed, onEdit, onRemove }: { entry: PermissionEntry | null; pattern: string; decisionText: string; who: string; busyId: string | null; armed: boolean; onEdit(e: PermissionEntry): void; onRemove(e: PermissionEntry): void }) {
  const t = useT();
  if (!entry) return null;
  const busy = busyId !== null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
      <Btn kind="quiet" label={t("settings.perm.edit")} a11y={t("settings.perm.editA11y", { decision: decisionText, role: who, pattern })} disabled={busy} onPress={() => onEdit(entry)} />
      <Btn kind={armed ? "secondary" : "quiet"} label={armed ? t("settings.perm.confirmRemove") : t("settings.perm.remove")} a11y={t("settings.perm.removeA11y", { decision: decisionText, role: who, pattern })}
        state={busyId === entry.id ? "busy" : undefined} disabled={busy} onPress={() => onRemove(entry)} />
    </View>
  );
}

type Preview = { state: "idle" } | { state: "loading" } | { state: "done"; result: ReplayPreview } | { state: "error"; error: string };

// The match count of the candidate over the last 7 days. It waits for a pause in typing. An answer counts only for the key it was
// asked for, and a change of the key (or the sheet closing) drops the answer still in flight.
function useReplayPreview(repo: string, form: Form, ready: boolean): Preview {
  const replay = useRpc(permissionReplay);
  const [answer, setAnswer] = useState<{ key: string; preview: Preview } | null>(null);
  const [guard] = useState(createRequestGuard);
  const { role, match, decision, scope } = form;
  const key = `${role}\u0000${match}\u0000${decision}\u0000${scope}`;
  useEffect(() => {
    if (!ready) return undefined;
    const timer = setTimeout(() => {
      const token = guard.begin();
      const entry = { role: role as PermissionEntryInput["role"], match: match.trim(), decision, scope };
      replay({ repo, entry }).then(
        (result) => { if (guard.isCurrent(token)) setAnswer({ key, preview: { state: "done", result } }); },
        (e) => { if (guard.isCurrent(token)) setAnswer({ key, preview: { state: "error", error: msg(e) } }); },
      );
    }, PREVIEW_DELAY_MS);
    return () => { clearTimeout(timer); guard.cancel(); };
  }, [key, ready, guard, replay, repo, role, match, decision, scope]);
  if (!ready) return { state: "idle" };
  return answer?.key === key ? answer.preview : { state: "loading" };
}

function EntrySheet(p: { repo: string; file: string; role: string; entry: PermissionEntry | null; toast: ToastApi; onClose(): void; onDone(): void }) {
  const { c } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const add = useRpc(permissionEntryAdd);
  const edit = useRpc(permissionEntryEdit);
  const [form, setForm] = useState<Form>(() => (p.entry ? formOf(p.entry) : emptyForm(p.role)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<Form>) => setForm((f) => patchForm(f, patch));
  const lim = limits(p.entry, form.scope);
  const errors = formErrors(form, p.entry);
  const editing = !!p.entry;
  const preview = useReplayPreview(p.repo, form, previewable(form, editing));
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (p.entry) await edit({ repo: p.repo, id: p.entry.id, changes: editChanges(form, p.entry) });
      else await add({ repo: p.repo, entry: addInput(form) });
      p.toast.show(t(p.entry ? "settings.perm.updated" : "settings.perm.added"), { variant: "success" });
      p.onDone();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const label = (text: string) => <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{text}</Text>;
  const group = (name: string, children: ReactNode) => <View accessibilityRole="radiogroup" accessibilityLabel={name} style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1], alignSelf: "flex-start", backgroundColor: c.surface2, borderRadius: radius.card, padding: optical }}>{children}</View>;
  const pick = choices(p.entry, form);
  return (
    <Sheet title={t(editing ? "settings.perm.editTitle" : "settings.perm.addTitle")} open onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ gap: space[3] }} footer={(
      <>
        {error ? <InlineError text={t("settings.perm.notSaved", { error })} onRetry={() => void submit()} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} onPress={p.onClose} />
          <Btn kind="accent" label={t(editing ? "settings.perm.saveChanges" : "settings.perm.save")} a11y={t(editing ? "settings.perm.saveChanges" : "settings.perm.save")} disabled={busy || !canSave(form, p.entry)} state={busy ? "busy" : undefined} onPress={() => void submit()} />
        </View>
      </>
    )}>
      {label(t("settings.perm.decision"))}
      {group(t("settings.perm.decision"), pick.decisions.map((d) => <Chip key={d} on={form.decision === d} label={t(DECISION_TEXT[d])} onPress={() => set({ decision: d })} />))}
      {lim.decisionFixed ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("settings.perm.grantNote")}</Text> : null}
      {label(t("settings.perm.roles"))}
      {group(t("settings.perm.roles"), pick.roles.map((r) => <Chip key={r} on={form.role === r} label={r === "*" ? t("settings.perm.allRoles") : r} onPress={() => set({ role: r })} />))}
      {label(t("settings.perm.scope"))}
      {group(t("settings.perm.scope"), pick.scopes.map((s) => <Chip key={s} on={form.scope === s} label={t(s === "local" ? "settings.perm.scopeLocal" : "settings.perm.scopeRepo")} onPress={() => set({ scope: s })} />))}
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t(p.entry ? "settings.perm.fixedNote" : "settings.perm.scopeLocalNote", { file: p.file })}</Text>
      {p.entry ? null : <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("settings.perm.scopePrNote", { file: p.file })}</Text>}
      {label(t("settings.perm.pattern"))}
      <SettingInput value={form.match} onChangeText={(v) => set({ match: v })} label={t("settings.perm.pattern")} mono autoFocus />
      {errors.includes("match") && form.match.length ? <InlineError text={t("settings.perm.err.match")} /> : null}
      {errors.includes("localCommandPrefix") ? <InlineError text={t("settings.perm.err.localCommandPrefix", { glob: localCommandBare(form.match) ?? "" })} /> : null}
      {errors.includes("repoRole") ? <InlineError text={t("settings.perm.err.repoRole")} /> : null}
      {lim.noExpiry ? null : (
        <>
          {label(t("settings.perm.expiry"))}
          {group(t("settings.perm.expiry"), pick.expiries.map((x) => <Chip key={x} on={form.expiry === x} label={x === "keep" ? t("settings.perm.expiryKeep", { until: p.entry?.until ? localDate(p.entry.until, timeZone) : "" }) : t(EXPIRY_TEXT[x])} onPress={() => set({ expiry: x })} />))}
        </>
      )}
      {errors.includes("repoExpiry") ? <InlineError text={t("settings.perm.err.repoExpiry")} /> : null}
      {label(t("settings.perm.reason"))}
      <SettingInput value={form.reason} onChangeText={(v) => set({ reason: v })} label={t("settings.perm.reason")} />
      {editing ? null : <PreviewLine preview={preview} />}
    </Sheet>
  );
}

function PreviewLine({ preview }: { preview: Preview }) {
  const { c } = useUi();
  const t = useT();
  if (preview.state === "idle") return null;
  if (preview.state === "error") return <InlineError text={t("settings.perm.countFailed", { error: preview.error })} />;
  const style = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  if (preview.state === "loading") return <Text accessibilityLiveRegion="polite" style={style}>{t("settings.perm.counting")}</Text>;
  const { matched, total, unjudged, skipped } = preview.result;
  return (
    <View accessibilityLiveRegion="polite" style={{ gap: space[1] }}>
      <Text style={{ ...style, color: c.foreground }}>{t("settings.perm.matches", { matched, total })}</Text>
      {unjudged ? <Text style={style}>{t("settings.perm.unjudged", { n: unjudged })}</Text> : null}
      {skipped ? <Text style={style}>{t("settings.perm.skipped", { n: skipped })}</Text> : null}
    </View>
  );
}
