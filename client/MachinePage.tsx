import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { FeedGate } from "./FeedGate";
import { useT } from "./i18n";
import { useMachine } from "./MachineContext";
import { MachineDecisions } from "./MachineDecisions";
import { IconButton, Skeleton, useUi } from "./kit";
import { MachineHostPanel } from "./MachineHostPanel";
import { ProvidersPanel } from "./ProvidersPanel";
import { contentWidth, space, type } from "./tokens";

// The toolbar button of the Machine page: the open item count at its corner and in its accessible name; pressed while the page is open.
export function MachineButton({ open, onPress }: { open: boolean; onPress(): void }) {
  const t = useT();
  const { count } = useMachine();
  return <IconButton icon="Server" label={count ? t("shell.machine.buttonCount", { count }) : t("shell.machine.button")} badge={count} pressed={open} onPress={onPress} />;
}

// The Machine page (docs/board.md, Machine page): the part of the board that belongs to this machine, not to one repository.
// The Machine heading, the feed's loading and error states, and one slot each for Decisions, Providers and Host.
// Decisions is filled (client/MachineDecisions.tsx), Providers is filled (client/ProvidersPanel.tsx), and Host is filled (client/MachineHostPanel.tsx).
export function MachinePage({ openAgent, repo, onRunSettings }: { openAgent?: (agentId: string) => void; repo?: string; onRunSettings?(): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const { feed, gate } = useMachine();
  const pad = compact ? space[3] : space[6];
  const sections = [
    { id: "decisions", title: t("shell.machine.decisions") },
    // Providers draws its own heading row: the title, the tile count and the profile menu (client/ProvidersPanel.tsx).
    { id: "providers", title: null },
    { id: "host", title: t("shell.machine.host") },
  ];
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[4], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <Text accessibilityRole="header" style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("shell.machine.title")}</Text>
          <FeedGate gate={gate} what={t("shell.machine.what")} skeleton={feed ? null : <Skeleton h={52} />} />
          {feed ? sections.map((s) => (
            <View key={s.id} testID={`machine-${s.id}`} style={{ gap: space[2] }}>
              {s.title ? <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{s.title}</Text> : null}
              {s.id === "providers" ? <ProvidersPanel feed={feed} repo={repo} onRunSettings={onRunSettings} /> : null}
              {s.id === "decisions" ? <MachineDecisions openAgent={openAgent} /> : null}
              {s.id === "host" ? <MachineHostPanel /> : null}
            </View>
          )) : null}
        </View>
      </ScrollView>
    </View>
  );
}
