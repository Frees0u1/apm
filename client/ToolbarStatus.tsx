// The status cluster of the toolbar's title row: Live, the burn-rate chip and the engine chip.
// With one repository the engine shows here, not in its lane header; several keep a chip in each lane header.
import { Text, View } from "react-native";
import { EngineChip } from "./Apm";
import { BurnRateChip } from "./BurnRate";
import { useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";

export function ToolbarStatus({ live, one, onOpenApm, onOpenNeeds }: { live: boolean; one: string | null; onOpenApm(repo: string): void; onOpenNeeds?(): void }) {
  const { c, compact } = useUi();
  return (
    <>
      {live ? (
        <View accessible accessibilityLabel="Live updates on" style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
          <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: c.statusSuccess }} />
          {compact ? null : <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Live</Text>}
        </View>
      ) : null}
      {one ? <BurnRateChip repo={one} dotOnly={compact} /> : null}
      {one ? <EngineChip repo={one} dotOnly={compact} onOpen={() => onOpenApm(one)} onOpenNeeds={onOpenNeeds} /> : null}
    </>
  );
}
