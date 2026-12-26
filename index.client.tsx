import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { EntryRow, RichSidebar } from "./client/Sidebar";
import { apmSettings, ISSUE_CARD_KIND, issueCardSchema, newRequestId, submitRequest } from "./shared/contracts";
import { IssueCardItem } from "./client/IssueCardItem";
import { ApmScreen } from "./client/Screen";
import { t } from "./client/i18n";

const ID = "apm";

// Lite (the default) is the icon row alone and reads nothing. Rich adds the overview panel; keyed by the repositories so a
// change to them resubscribes.
function Item(props: PluginSidebarItemProps) {
  const settings = useSettings(apmSettings);
  return settings.status === "ready" && settings.values.sidebar === "rich"
    ? <RichSidebar key={settings.values.repos.join()} {...props} />
    : <EntryRow {...props} />;
}

// Screen params carry strings only; a nonce makes a repeated open act again.
const nonce = () => String(Date.now());

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: ID, title: t("shell.plugin.title"), Component: ApmScreen }),
    client.addSidebarHeaderItem({ id: ID, title: t("shell.plugin.title"), Component: Item }),
    // New request (docs/design.md 6.1): from the command center, and as /request in a board repository's checkout.
    client.addCommandCenterItem({
      id: "apm-request", title: t("shell.plugin.newRequest"), icon: "Plus", context: "global", keywords: ["issue", "request", "apm", "file"],
      onSelect: ({ openScreen }) => openScreen({ screenId: ID, params: { compose: nonce() } }),
    }),
    client.addSlashCommand({
      name: "request", description: t("shell.plugin.requestHelp"), argumentHint: t("shell.plugin.requestHint"), context: "workspace",
      onSubmit: async ({ args, workspace, rpc, openScreen }) => {
        if (!args.trim()) return openScreen({ screenId: ID, params: { compose: nonce() } });
        await rpc(submitRequest, { cwd: workspace.directory, text: args, requestId: newRequestId() });
        openScreen({ screenId: ID, params: { requests: nonce() } });
      },
    }),
    // The issue card the board's server appends to the drafting agent's chat after filing or applying a change.
    client.addTimelineRenderer({ kind: ISSUE_CARD_KIND, version: 1, schema: issueCardSchema, Component: IssueCardItem }),
    // A tapped notification opens the board on the issue, on the draft preview, or on the Requests list after a failure.
    client.onNotificationOpen(({ event, openScreen }) => {
      const d = event.data ?? {};
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      if (str(d.issue) && str(d.repo)) openScreen({ screenId: ID, params: { repo: str(d.repo), issue: str(d.issue), at: nonce() } });
      else if (str(d.preview)) openScreen({ screenId: ID, params: { preview: str(d.preview), at: nonce() } });
      else if (str(d.requestId)) openScreen({ screenId: ID, params: { requests: nonce() } });
    }),
  ];
  return () => { for (const off of cleanups) void off(); };
}
