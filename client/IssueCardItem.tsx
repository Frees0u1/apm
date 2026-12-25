// The issue card in the agent's chat (a timeline renderer): the line of what happened to the issue, its title and tags.
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { IssueCard } from "../shared/contracts";
import { useT } from "./i18n";
import { open, Press, type C } from "./kit";
import { optical, radius, space, type } from "./tokens";

function verbLine(t: ReturnType<typeof useT>, d: IssueCard): string | null {
  const number = d.number ?? "";
  switch (d.verb) {
    case "drafted": return t("requests.card.drafted", { repo: d.repo });
    case "filed": return t("requests.card.filed", { number, repo: d.repo });
    case "updated": return t("requests.card.updated", { number });
    case "closed": return t("requests.card.closed", { number });
    default: return null;
  }
}

export function IssueCardItem({ item, theme }: PluginTimelineItemProps<IssueCard>) {
  const t = useT();
  const c: C = theme.colors;
  const d = item.data;
  if (d.verb === "note") {
    return (
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2], paddingVertical: space[1] + optical }}>
        <Icon name="Info" size={14} color={c.foregroundMuted} />
        <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{d.text}</Text>
      </View>
    );
  }
  const tags = [d.type, d.state, ...d.labels.filter((l) => l !== d.state)].filter((x): x is string => !!x);
  return (
    <Press accessibilityRole={d.url ? "link" : undefined} disabled={!d.url} dim={false} onPress={() => d.url && open(d.url)}
      style={{ borderWidth: 1, borderColor: c.border, borderRadius: radius.card, paddingVertical: space[3], paddingHorizontal: space[3] + optical, gap: space[2], backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
        <Icon name={d.verb === "drafted" ? "FileText" : "CircleCheck"} size={14} color={({ drafted: c.accent, closed: c.foregroundMuted } as Record<string, string>)[d.verb] ?? c.statusSuccess} />
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{verbLine(t, d)}</Text>
      </View>
      {d.title ? <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: type.title.fontWeight, color: c.foreground }}>{d.title}</Text> : null}
      {tags.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
          {tags.map((tag) => (
            <View key={tag} style={{ height: 20, justifyContent: "center", borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, paddingHorizontal: space[2], backgroundColor: c.surface2 }}>
              <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foreground }}>{tag}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {d.text ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{d.text}</Text> : null}
    </Press>
  );
}
