import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, useWindowDimensions } from "react-native";
import { ApmBrandMark } from "./brand";
import { useT } from "./i18n";
import { PickRow, Press, Sheet, useUi } from "./kit";
import { useRequests } from "./Requests";
import { optical, space, type } from "./tokens";

// The brand mark, then the title. On a phone a failed request adds a worded pill beside the Outbox, Requests and Settings buttons: the mark then gives its
// room to the name, and under 360 px the name is shown without its owner (its accessible name keeps both). The title names the repository the Board shows. With several repositories it is a button that opens the list.
// The Board reads no other repository, so the title has no dot and the rows have no counts (docs/design.md 2.1).
export function RepoTitle(p: { repos: string[]; repo: string; onRepo(repo: string): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const [picking, setPicking] = useState(false);
  const { width } = useWindowDimensions();
  const failed = !!useRequests()?.rows.some((r) => r.status === "failed");
  const crowded = compact && failed;
  const shown = crowded && width < 360 ? p.repo.split("/").pop() : p.repo;
  const mark = crowded ? null : <ApmBrandMark size={compact ? 26 : 28} />;
  const title = { fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground } as const;
  if (p.repos.length < 2) return p.repo ? <>{mark}<Text numberOfLines={1} accessibilityLabel={p.repo} style={[{ flexShrink: 1 }, title]}>{shown}</Text></> : null;
  return (
    <>
      {mark}
      <Press accessibilityRole="button" accessibilityLabel={t("shell.repo.changeA11y", { repo: p.repo })} onPress={() => setPicking(true)} hitSlop={compact ? 6 : 2}
        style={{ flexShrink: 1, minHeight: compact ? 44 : 36, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
        <Text numberOfLines={1} style={[{ flexShrink: 1 }, title]}>{shown}</Text>
        <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
      </Press>
      <Sheet title={t("shell.repo.title")}open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {p.repos.map((r) => (
          <PickRow key={r} label={r} current={r === p.repo} a11y={r} onPress={() => { setPicking(false); p.onRepo(r); }} />
        ))}
      </Sheet>
    </>
  );
}
