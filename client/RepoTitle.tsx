import { Icon } from "@getpaseo/plugin/client/ui";
import { useContext, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import { ApmBrandMark } from "./brand";
import { reviewBadge } from "./format";
import { PickRow, Press, Sheet, TABULAR, useUi } from "./kit";
import { RepoEnginesContext } from "./RepoEngines";
import { useRequests } from "./Requests";
import { optical, radius, space, type } from "./tokens";

// The brand mark, then the title. On a phone a failed request adds a worded pill beside the Outbox, Requests and Settings buttons: the mark then gives its
// room to the name, and under 360 px the name is shown without its owner (its accessible name keeps both). The title names the repository the Board shows. With several repositories it is a button that opens the list; each row
// counts the items waiting for you there, and a dot on the title says another repository has some (docs/design.md 2.1).
export function RepoTitle(p: { repos: string[]; repo: string; onRepo(repo: string): void }) {
  const { c, compact } = useUi();
  const engines = useContext(RepoEnginesContext);
  const [picking, setPicking] = useState(false);
  const { width } = useWindowDimensions();
  const failed = !!useRequests()?.rows.some((r) => r.status === "failed");
  const crowded = compact && failed;
  const shown = crowded && width < 360 ? p.repo.split("/").pop() : p.repo;
  const mark = crowded ? null : <ApmBrandMark size={compact ? 26 : 28} />;
  const title = { fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground } as const;
  if (p.repos.length < 2) return p.repo ? <>{mark}<Text numberOfLines={1} accessibilityLabel={p.repo} style={[{ flexShrink: 1 }, title]}>{shown}</Text></> : null;
  const waiting = (repo: string) => reviewBadge([engines.get(repo.toLowerCase())?.inbox]);
  const elsewhere = p.repos.some((r) => r !== p.repo && waiting(r) > 0);
  return (
    <>
      {mark}
      <Press accessibilityRole="button" accessibilityLabel={`Repository: ${p.repo}. Change${elsewhere ? ". Another repository needs you" : ""}`} onPress={() => setPicking(true)} hitSlop={compact ? 6 : 2}
        style={{ flexShrink: 1, minHeight: compact ? 44 : 36, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
        <Text numberOfLines={1} style={[{ flexShrink: 1 }, title]}>{shown}</Text>
        <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
        {elsewhere ? <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: c.statusDanger }} /> : null}
      </Press>
      <Sheet title="Repository" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {p.repos.map((r) => {
          const n = waiting(r);
          return (
            <PickRow key={r} label={r} current={r === p.repo} a11y={n ? `${r}, ${n} waiting for you` : r}
              detail={n ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{n}</Text> : undefined}
              onPress={() => { setPicking(false); p.onRepo(r); }} />
          );
        })}
      </Sheet>
    </>
  );
}
