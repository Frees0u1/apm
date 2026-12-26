// The Supervisor outbox in the toolbar's title row (docs/design.md 9.2a): the messages the supervisor sent with
// `apm-flow supervisor say`, newest first, in a sheet. Wide: an outlined button with the age of the newest message. Compact:
// an icon button. It only reads; a message has no unread state and opens nothing.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { ago, type Narrative } from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { Press, Sheet, TABULAR, useUi } from "./kit";
import { useShellFeeds } from "./RepoEngines";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";

export function SupervisorOutbox({ repo }: { repo: string }) {
  const { c, compact } = useUi();
  const t = useT();
  const { status } = useShellFeeds(repo);
  const now = useNow();
  const [open, setOpen] = useState(false);
  const messages = status?.panel?.outbox ?? [];
  const newest = messages[0];
  const label = newest ? t("supervisor.outbox.summary", { count: messages.length, age: ago(newest.at, now, t) }) : t("supervisor.outbox.summaryEmpty");
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={label} onPress={() => setOpen(true)} hitSlop={compact ? 2 : 6}
        style={compact ? { width: 40, height: 40, borderRadius: radius.control, alignItems: "center", justifyContent: "center" } : { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}>
        {compact ? <Icon name="MessageSquare" size={16} color={c.foregroundMuted} /> : (
          <View style={{ height: 32, paddingHorizontal: space[3], borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
            <Icon name="MessageSquare" size={14} color={c.foregroundMuted} />
            <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground }}>{t("supervisor.outbox.title")}</Text>
            {newest ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(newest.at, now, t)}</Text> : null}
            <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
          </View>
        )}
      </Press>
      <Sheet title={t("supervisor.outbox.title")} open={open} onOpenChange={setOpen} contentContainerStyle={{ padding: space[4], gap: space[2] }}>
        {messages.length ? messages.map((m) => <Message key={m.at} m={m} now={now} />) : (
          <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("supervisor.outbox.empty")}</Text>
        )}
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
