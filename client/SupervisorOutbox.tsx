// The Supervisor outbox in the toolbar's title row (docs/design.md 9.2a): the messages the supervisor sent with
// `apm-flow supervisor say`, newest first, in a sheet. Wide: an outlined button with the age of the newest message. Compact:
// an icon button. It only reads; a message has no unread state and opens nothing.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { ago, outboxList, type Narrative } from "../shared/contracts";
import { FeedRetry } from "./FeedGate";
import { errorText } from "./format";
import { useT, type MessageKey } from "./i18n";
import { Press, Sheet, Skeleton, TABULAR, useUi } from "./kit";
import { useShellFeeds } from "./RepoEngines";
import { optical, radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";

function useCompactOutbox(repo: string, open: boolean, enabled: boolean, stamp: string) {
  const fetchOutbox = useLatest(useRpc(outboxList));
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ repo: string; key: string; messages: Narrative[] } | null>(null);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  const key = `${repo}\0${stamp}\0${attempt}`;

  useEffect(() => {
    if (!open || !enabled) return;
    let live = true;
    fetchOutbox.current({ repo }).then(
      (res) => {
        if (!live) return;
        setFailed(null);
        setLoaded({ repo, key, messages: res.messages });
      },
      (err: unknown) => {
        if (!live) return;
        setFailed({ key, error: errorText(err instanceof Error ? err.message : String(err)) });
      },
    );
    return () => { live = false; };
  }, [open, enabled, repo, key, fetchOutbox]);

  const messages = loaded && loaded.repo === repo ? loaded.messages : null;
  const error = failed && failed.key === key ? failed.error : null;
  const loading = enabled && open && loaded?.key !== key && error === null;
  return { messages, error, loading, retry: () => setAttempt((n) => n + 1) };
}

function OutboxSheetBody({ messages, error, loading, now, onRetry }: { messages: Narrative[] | null; error: string | null; loading: boolean; now: number; onRetry(): void }) {
  const { c } = useUi();
  const t = useT();
  const what = t("supervisor.outbox.title");
  if (error && !messages) return <FeedRetry text={t("common.loadFailed", { what, error })} what={what} onRetry={onRetry} />;
  if (loading && !messages) return <Skeleton h={72} r={radius.card} />;
  const list = messages ?? [];
  return (
    <>
      {error ? <FeedRetry text={t("common.loadFailed", { what, error })} what={what} onRetry={onRetry} /> : null}
      {list.length ? list.map((m) => <Message key={m.at} m={m} now={now} />) : (
        <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("supervisor.outbox.empty")}</Text>
      )}
    </>
  );
}

function outboxMeta(panel: { outbox?: Narrative[]; outboxSummary?: { count: number; newestAt: string | null } } | null | undefined) {
  const summary = panel?.outboxSummary;
  const inline = panel?.outbox ?? [];
  if (summary !== undefined) {
    return { isCompact: true, inline, count: summary.count, newestAt: summary.newestAt, stamp: `${summary.count}\0${summary.newestAt ?? ""}` };
  }
  return { isCompact: false, inline, count: inline.length, newestAt: inline[0]?.at ?? null, stamp: "" };
}

export function SupervisorOutbox({ repo }: { repo: string }) {
  const { c, compact } = useUi();
  const t = useT();
  const { status } = useShellFeeds(repo);
  const now = useNow();
  const [open, setOpen] = useState(false);

  const meta = outboxMeta(status?.panel);
  const label = meta.newestAt ? t("supervisor.outbox.summary", { count: meta.count, age: ago(meta.newestAt, now, t) }) : t("supervisor.outbox.summaryEmpty");
  const remote = useCompactOutbox(repo, open, meta.isCompact, meta.stamp);
  const messages = meta.isCompact ? remote.messages : meta.inline;

  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={label} onPress={() => setOpen(true)} hitSlop={compact ? 2 : 6}
        style={compact ? { width: 40, height: 40, borderRadius: radius.control, alignItems: "center", justifyContent: "center" } : { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}>
        {compact ? <Icon name="MessageSquare" size={16} color={c.foregroundMuted} /> : (
          <View style={{ height: 32, paddingHorizontal: space[3], borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
            <Icon name="MessageSquare" size={14} color={c.foregroundMuted} />
            <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground }}>{t("supervisor.outbox.title")}</Text>
            {meta.newestAt ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(meta.newestAt, now, t)}</Text> : null}
            <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
          </View>
        )}
      </Press>
      <Sheet title={t("supervisor.outbox.title")} open={open} onOpenChange={setOpen} contentContainerStyle={{ padding: space[4], gap: space[2] }}>
        <OutboxSheetBody messages={messages} error={meta.isCompact ? remote.error : null} loading={meta.isCompact ? remote.loading : false} now={now} onRetry={remote.retry} />
      </Sheet>
    </>
  );
}

function Message({ m, now }: { m: Narrative; now: number }) {
  const { c } = useUi();
  const t = useT();
  const parts: readonly [MessageKey, string][] = [["supervisor.outbox.now", m.now], ["supervisor.outbox.stuck", m.stuck], ["supervisor.outbox.needs", m.needs]];
  return (
    <View accessible accessibilityLabel={t(m.by ? "supervisor.outbox.messageBy" : "supervisor.outbox.message", { age: ago(m.at, now, t), by: m.by ?? "", parts: parts.map(([k, v]) => `${t(k)}: ${v}`).join(". ") })}
      style={{ padding: space[3], gap: space[2], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", gap: space[2] }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(m.at, now, t)}</Text>
        {m.by ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{m.by}</Text> : null}
      </View>
      {parts.map(([k, v]) => (
        <View key={k} style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t(k)}</Text>
          <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{v}</Text>
        </View>
      ))}
    </View>
  );
}
