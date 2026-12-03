import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ApmScreen } from "./client/Screen";

const ID = "apm";

function Item({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="KanbanSquare" active={currentScreen?.screenId === ID} onPress={() => openScreen({ screenId: ID })} />;
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: ID, title: "APM", Component: ApmScreen });
  client.addSidebarHeaderItem({ id: ID, title: "APM", Component: Item });
  return () => {};
}
