import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text } from "react-native";
import { sidebarSummary, type SidebarSummary } from "../shared/contracts";
import { localDayStart, sidebarRows } from "./sidebarRows";
import { useNow } from "./useNow";
import { type } from "./tokens";

const ID = "apm";

// The rich sidebar's rows below the icon row. It mounts only in rich mode: lite opens no subscription. A new local day
// resubscribes with the new start of the day.
export function SidebarRows({ theme, openScreen }: Pick<PluginSidebarItemProps, "theme" | "openScreen">) {
  const dayStart = localDayStart(useNow(60_000));
  const [summary, setSummary] = useState<SidebarSummary | null>(null);
  const { status } = useSubscription(sidebarSummary as never, { dayStart }, (e) => setSummary(e as SidebarSummary));
  return (
    <>
      {sidebarRows(summary, status === "error" || status === "closed").map((r) => (
        <SidebarRow
          key={r.id}
          id={`apm-${r.id}`}
          label={r.label}
          onPress={() => openScreen({ screenId: ID })}
          trailing={<Text style={{ color: theme.colors.foregroundMuted, fontSize: type.meta.fontSize }}>{r.value}</Text>}
        />
      ))}
    </>
  );
}
