import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  approvePr, boardIssues, boardPrs, configSchema, getConfig, moveIssue, prSummary, saveConfig,
  type Config, type Issue, type Pr,
} from "../shared/contracts";
import { canDrag, Draggable, DropZone } from "./dnd";
import { openExternal } from "./web";

type C = PluginScreenProps["theme"]["colors"];
type Tab = "tasks" | "reviews" | "settings";
const REFRESH_MS = 60_000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ApmScreen({ theme, layout }: PluginScreenProps) {
  const c = theme.colors;
  const fetchConfig = useRpc(getConfig);
  const cfg = useQuery({ queryKey: ["apm", "config"], queryFn: () => fetchConfig({}) });
  const configured = !!cfg.data?.config.repo;
  const [tab, setTab] = useState<Tab>("tasks");
  const shown: Tab = cfg.data && !configured ? "settings" : tab;

  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: layout.compact ? 12 : 20, paddingVertical: 10, borderBottomWidth: 1, borderColor: c.border }}>
        {(["tasks", "reviews", "settings"] as const).map((t) => (
          <Chip key={t} c={c} active={shown === t} disabled={!configured && t !== "settings"} onPress={() => setTab(t)}
            label={{ tasks: "Tasks", reviews: "Reviews", settings: "Settings" }[t]} />
        ))}
        <View style={{ flex: 1 }} />
        {cfg.data?.user ? <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{cfg.data.config.repo} · as {cfg.data.user}</Text> : null}
      </View>
      {cfg.isLoading ? <Muted c={c}>Loading…</Muted>
        : cfg.error ? <ErrorLine c={c} text={msg(cfg.error)} />
        : shown === "settings" && cfg.data ? <Settings c={c} data={cfg.data} onSaved={() => setTab("tasks")} />
        : shown === "tasks" && cfg.data ? <TaskBoard c={c} states={cfg.data.config.stateLabels} compact={layout.compact} />
        : <ReviewBoard c={c} compact={layout.compact} />}
    </View>
  );
}

/* ---------- Tasks: columns are state labels; drag or "Move to…" swaps the label ---------- */

const NONE = "__none__";

function TaskBoard({ c, states, compact }: { c: C; states: string[]; compact: boolean }) {
  const qc = useQueryClient();
  const key = ["apm", "issues"];
  const list = useRpc(boardIssues);
  const move = useRpc(moveIssue);
  const q = useQuery({ queryKey: key, queryFn: () => list({}), refetchInterval: REFRESH_MS });
  const [hover, setHover] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: (v: { number: number; to: string }) => move(v),
    onMutate: async ({ number, to }) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<{ issues: Issue[] }>(key);
      qc.setQueryData<{ issues: Issue[] }>(key, (d) => d && { issues: d.issues.map((i) => (i.number === number ? { ...i, state: to } : i)) });
      return { prev };
    },
    onError: (_e, _v, ctx) => ctx?.prev && qc.setQueryData(key, ctx.prev),
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const columns = useMemo(() => {
    const issues = q.data?.issues ?? [];
    const by = new Map<string, Issue[]>([[NONE, []], ...states.map((s) => [s, []] as [string, Issue[]])]);
    for (const i of issues) by.get(i.state ?? NONE)?.push(i);
    return [...by].filter(([s, items]) => s !== NONE || items.length > 0);
  }, [q.data, states]);
  const drop = (to: string) => (number: number) => {
    const cur = q.data?.issues.find((i) => i.number === number);
    if (cur && cur.state !== to) mut.mutate({ number, to });
  };

  if (q.isLoading) return <Muted c={c}>Loading issues…</Muted>;
  if (q.error) return <ErrorLine c={c} text={msg(q.error)} onRetry={() => q.refetch()} />;
  return (
    <View style={{ flex: 1 }}>
      {mut.error ? <ErrorLine c={c} text={`Move failed and was undone: ${msg(mut.error)}`} /> : null}
      <Board>
        {columns.map(([state, items]) => (
          <Column key={state} c={c} compact={compact} title={state === NONE ? "No state" : state} count={items.length} highlight={hover === state}>
            {state === NONE ? <CardList items={items} render={(i) => <IssueCard c={c} issue={i} states={states} onMove={(to) => mut.mutate({ number: i.number, to })} />} />
              : (
                <DropZone onDrop={drop(state)} onHover={(on) => setHover(on ? state : (h) => (h === state ? null : h))}>
                  <CardList items={items} empty={canDrag ? "Drop here" : "Empty"} c={c}
                    render={(i) => <IssueCard c={c} issue={i} states={states} onMove={(to) => mut.mutate({ number: i.number, to })} />} />
                </DropZone>
              )}
          </Column>
        ))}
      </Board>
    </View>
  );
}

function IssueCard({ c, issue, states, onMove }: { c: C; issue: Issue; states: string[]; onMove: (to: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Draggable id={issue.number}>
      <Card c={c}>
        <Pressable accessibilityRole="link" accessibilityLabel={`Open issue #${issue.number}`} onPress={() => void openExternal(issue.url)}>
          <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "500" }}>{issue.title}</Text>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 6 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12, flex: 1 }}>#{issue.number}</Text>
          <SmallButton c={c} label={open ? "Cancel" : "Move to…"} a11y={`Move issue #${issue.number}`} onPress={() => setOpen(!open)} />
        </View>
        {open ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
            {states.filter((s) => s !== issue.state).map((s) => (
              <Chip key={s} c={c} label={s} onPress={() => { setOpen(false); onMove(s); }} />
            ))}
          </View>
        ) : null}
      </Card>
    </Draggable>
  );
}

/* ---------- Reviews: columns follow my latest verdict ---------- */

const PR_TITLES: Record<Pr["column"], string> = { review: "To review", changes: "Changes requested", approved: "Approved", draft: "Draft" };
const CHECK_TEXT: Record<Pr["checks"], string> = { pass: "Checks passed", fail: "Checks failed", pending: "Checks running", none: "No checks" };

function ReviewBoard({ c, compact }: { c: C; compact: boolean }) {
  const list = useRpc(boardPrs);
  const q = useQuery({ queryKey: ["apm", "prs"], queryFn: () => list({}), refetchInterval: REFRESH_MS });
  if (q.isLoading) return <Muted c={c}>Loading pull requests…</Muted>;
  if (q.error) return <ErrorLine c={c} text={msg(q.error)} onRetry={() => q.refetch()} />;
  const prs = q.data?.prs ?? [];
  return (
    <Board>
      {(Object.keys(PR_TITLES) as Pr["column"][]).map((col) => {
        const items = prs.filter((p) => p.column === col);
        return (
          <Column key={col} c={c} compact={compact} title={PR_TITLES[col]} count={items.length}>
            <CardList items={items} empty="Empty" c={c} render={(p) => <PrCard c={c} pr={p} />} />
          </Column>
        );
      })}
    </Board>
  );
}

function PrCard({ c, pr }: { c: C; pr: Pr }) {
  const qc = useQueryClient();
  const summarize = useRpc(prSummary);
  const approve = useRpc(approvePr);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const sum = useQuery({ queryKey: ["apm", "summary", pr.number, pr.headSha], queryFn: () => summarize({ number: pr.number }), enabled: open });
  const mut = useMutation({
    mutationFn: () => approve({ number: pr.number, headSha: sum.data?.headSha ?? pr.headSha }),
    onSettled: () => { setConfirming(false); void qc.invalidateQueries({ queryKey: ["apm", "prs"] }); },
  });
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(t);
  }, [confirming]);
  const checkColor = { pass: c.statusSuccess, fail: c.statusDanger, pending: c.statusWarning, none: c.foregroundMuted }[pr.checks];
  const canApprove = pr.column === "review" || pr.column === "changes";

  return (
    <Card c={c}>
      <Pressable accessibilityRole="link" accessibilityLabel={`Open PR #${pr.number}`} onPress={() => void openExternal(pr.url)}>
        <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "500" }}>{pr.title}</Text>
      </Pressable>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, marginTop: 4 }}>
        #{pr.number} · {pr.author}{pr.state ? ` · ${pr.state}` : ""} · <Text style={{ color: checkColor }}>● {CHECK_TEXT[pr.checks]}</Text>
      </Text>
      <View style={{ flexDirection: "row", gap: 6, marginTop: 8 }}>
        <SmallButton c={c} label={open ? "Hide summary" : "Summary"} a11y={`Summarize PR #${pr.number}`} onPress={() => setOpen(!open)} />
        {canApprove ? (
          <SmallButton c={c} primary label={mut.isPending ? "Approving…" : confirming ? `Confirm approve #${pr.number}` : "Approve"}
            a11y={confirming ? `Confirm approve PR #${pr.number}` : `Approve PR #${pr.number}`} disabled={mut.isPending}
            onPress={() => (confirming ? mut.mutate() : setConfirming(true))} />
        ) : null}
      </View>
      {mut.error ? <Text style={{ color: c.statusDanger, fontSize: 12, marginTop: 6 }}>{msg(mut.error)}</Text> : null}
      {open ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          {sum.isLoading ? <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Loading…</Text>
            : sum.error ? <Text style={{ color: c.statusDanger, fontSize: 12 }}>{msg(sum.error)}</Text>
            : sum.data ? (
              <>
                <Text style={{ color: c.foreground, fontSize: 12 }}>{sum.data.stats}{sum.data.checks.length ? ` · ${sum.data.checks.join("，")}` : ""}</Text>
                {sum.data.verdict ? <Block c={c} title="Latest verdict" text={sum.data.verdict} /> : null}
                <Block c={c} title="Description" text={sum.data.body || "(none)"} />
                <Block c={c} title={`Files (${sum.data.files.length})`} text={sum.data.files.slice(0, 20).join("\n") + (sum.data.files.length > 20 ? "\n…" : "")} />
              </>
            ) : null}
        </View>
      ) : null}
    </Card>
  );
}

/* ---------- Settings ---------- */

function Settings({ c, data, onSaved }: { c: C; data: { config: Config; path: string; user: string | null; error: string | null }; onSaved: () => void }) {
  const qc = useQueryClient();
  const save = useRpc(saveConfig);
  const [form, setForm] = useState({ ...data.config, stateLabels: data.config.stateLabels.join(", ") });
  const mut = useMutation({
    mutationFn: () => save(configSchema.parse({ ...form, repo: form.repo.trim(), stateLabels: form.stateLabels.split(",").map((s) => s.trim()).filter(Boolean) })),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ["apm"] }); onSaved(); },
  });
  const field = (k: keyof typeof form, label: string, placeholder: string) => (
    <View style={{ gap: 4 }}>
      <Text nativeID={`apm-${k}`} style={{ color: c.foreground, fontSize: 13, fontWeight: "500" }}>{label}</Text>
      <TextInput accessibilityLabelledBy={`apm-${k}`} accessibilityLabel={label} value={form[k]} placeholder={placeholder} placeholderTextColor={c.foregroundMuted}
        autoCapitalize="none" autoCorrect={false} onChangeText={(v) => setForm({ ...form, [k]: v })}
        style={{ color: c.foreground, borderWidth: 1, borderColor: c.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: c.surface1 }} />
    </View>
  );
  return (
    <ScrollView contentContainerStyle={{ padding: 20, gap: 14, maxWidth: 560 }}>
      {data.error ? <ErrorLine c={c} text={data.error} /> : null}
      {field("repo", "Repository", "owner/name")}
      {field("stateLabels", "State columns (issue labels, comma-separated, in order)", "Backlog, Todo, In progress")}
      {field("ghUser", "Act as gh account (empty = active account)", "")}
      {field("ghPath", "gh path", "gh")}
      {field("verdictPattern", "Verdict comment pattern (regex)", "verdict|review")}
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        Acting as {data.user ?? "not signed in"}. GH_TOKEN in the environment is always ignored. Saved to {data.path}
      </Text>
      {mut.error ? <Text style={{ color: c.statusDanger, fontSize: 13 }}>{msg(mut.error)}</Text> : null}
      <View style={{ flexDirection: "row" }}>
        <SmallButton c={c} primary label={mut.isPending ? "Saving…" : "Save"} a11y="Save settings" disabled={mut.isPending} onPress={() => mut.mutate()} />
      </View>
    </ScrollView>
  );
}

/* ---------- Small components ---------- */

function Board({ children }: { children: ReactNode }) {
  return (
    <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12, alignItems: "stretch" }}>
      {children}
    </ScrollView>
  );
}

function Column({ c, compact, title, count, highlight, children }: { c: C; compact: boolean; title: string; count: number; highlight?: boolean; children: ReactNode }) {
  return (
    <View style={{ width: compact ? 260 : 300, borderRadius: 12, padding: 10, gap: 8, backgroundColor: c.surface1, borderWidth: 1, borderColor: highlight ? c.accent : c.border }}>
      <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
        {title} <Text style={{ color: c.foregroundMuted, fontWeight: "500" }}>{count}</Text>
      </Text>
      {children}
    </View>
  );
}

function CardList<T extends { number: number }>({ items, render, empty, c }: { items: T[]; render: (t: T) => ReactNode; empty?: string; c?: C }) {
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8, flexGrow: 1 }}>
      {items.length ? items.map((t) => <View key={t.number}>{render(t)}</View>)
        : empty && c ? <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center", paddingVertical: 16 }}>{empty}</Text> : null}
    </ScrollView>
  );
}

const Card = ({ c, children }: { c: C; children: ReactNode }) => (
  <View style={{ backgroundColor: c.surface0, borderRadius: 10, borderWidth: 1, borderColor: c.border, padding: 10 }}>{children}</View>
);

function Chip({ c, label, active, disabled, onPress }: { c: C; label: string; active?: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: !!active, disabled: !!disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 16, opacity: disabled ? 0.4 : pressed ? 0.7 : 1,
        backgroundColor: active ? c.foreground : c.surface2 })}>
      <Text style={{ color: active ? c.surface0 : c.foreground, fontSize: 13, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

function SmallButton({ c, label, a11y, primary, disabled, onPress }: { c: C; label: string; a11y: string; primary?: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={a11y} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        backgroundColor: primary ? c.accent : c.surface2 })}>
      <Text style={{ color: primary ? c.accentForeground : c.foreground, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

const Block = ({ c, title, text }: { c: C; title: string; text: string }) => (
  <View style={{ gap: 2 }}>
    <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{title}</Text>
    <Text selectable style={{ color: c.foreground, fontSize: 12 }} numberOfLines={12}>{text}</Text>
  </View>
);

const Muted = ({ c, children }: { c: C; children: ReactNode }) => <Text style={{ color: c.foregroundMuted, padding: 20 }}>{children}</Text>;

function ErrorLine({ c, text, onRetry }: { c: C; text: string; onRetry?: () => void }) {
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "center", gap: 10, margin: 12, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.statusDanger }}>
      <Text style={{ color: c.foreground, flex: 1, fontSize: 13 }}>{text}</Text>
      {onRetry ? <SmallButton c={c} label="Retry" a11y="Retry" onPress={onRetry} /> : null}
    </View>
  );
}
