// The one list of the reads that the board client starts when a tab opens, and the reads that the shell keeps open on
// every tab (docs/development.md "Tab open benchmark"). `npm run bench:tabs` times these reads, and
// test/bench-tabs.test.mjs checks each entry against the client file that names it.
//
// An entry: `name` is the read (the key of `readsOf` in harness.ts), `kind` is `rpc` (resolves once) or `sub` (a
// subscription: the first pushed event is the first content), `file` is the client file that holds the RPC or
// subscription name `token`, and `startedBy` (optional) is the client file that makes that file run on open.
// Change this list when a tab starts a different read.

/** @typedef {{ name: string, kind: "rpc" | "sub", token: string, file: string, startedBy?: string }} Read */

/** The reads that every tab has open, all for the selected repository (client/Screen.tsx: RepoEnginesProvider, sidebar, toolbar). @type {Read[]} */
export const SHELL = [
  { name: "engineStatus", kind: "sub", token: "engineStatus", file: "client/Apm.tsx", startedBy: "client/RepoEngines.tsx" },
  { name: "inbox", kind: "sub", token: "inbox", file: "client/Apm.tsx", startedBy: "client/RepoEngines.tsx" },
  // The For you model: Needs you, In flight and the For you badge, which shows on every tab.
  { name: "forYouFeed", kind: "sub", token: "forYouFeed", file: "client/Apm.tsx", startedBy: "client/RepoEngines.tsx" },
  // Rich sidebar and the title when the board has multiple repositories share the server reads.
  { name: "sidebarSummary", kind: "sub", token: "sidebarSummary", file: "client/Sidebar.tsx" },
  { name: "whoami", kind: "rpc", token: "whoami", file: "client/Screen.tsx" },
];

// For you and Tasks both mount the shell's lists; the board reads them through client/board-context.ts.
// For you and Tasks also open the live runs and the runtime holds while they are open (client/RepoEngines.tsx TabEnginesProvider).
const TAB_ENGINE = [
  { name: "runsFeed", kind: "sub", token: "runsFeed", file: "client/Apm.tsx", startedBy: "client/RepoEngines.tsx" },
  { name: "runtimeFeed", kind: "sub", token: "runtimeFeed", file: "client/Apm.tsx", startedBy: "client/RepoEngines.tsx" },
];

const PRS = [
  { name: "boardPrs", kind: "rpc", token: "boardPrs", file: "client/board-context.ts", startedBy: "client/Screen.tsx" },
  { name: "boardPrPreview", kind: "rpc", token: "boardPrPreview", file: "client/board-context.ts", startedBy: "client/Screen.tsx" },
];

/** The reads each tab starts on open, in the order of the tab bar (client/Screen.tsx VIEW_ORDER). @type {{ tab: string, reads: Read[] }[]} */
export const TABS = [
  { tab: "For you", reads: [
    ...TAB_ENGINE,
    ...PRS,
    { name: "supervisorSummary", kind: "rpc", token: "supervisorSummary", file: "client/SupervisorDay.tsx", startedBy: "client/ReviewBoard.tsx" },
  ] },
  { tab: "Tasks", reads: [
    ...TAB_ENGINE,
    { name: "boardIssuePreview", kind: "rpc", token: "boardIssuePreview", file: "client/board-context.ts", startedBy: "client/TaskBoard.tsx" },
    { name: "boardIssues", kind: "rpc", token: "boardIssues", file: "client/board-context.ts", startedBy: "client/TaskBoard.tsx" },
    ...PRS,
  ] },
  // Agents reads status and inbox from the shell (RepoEnginesContext) and opens only runs, runtime and the line.
  { tab: "Agents", reads: [
    ...TAB_ENGINE,
    { name: "lineAt", kind: "rpc", token: "lineAt", file: "client/AgentsTab.tsx" },
  ] },
  // APM reads status from the shell (RepoEnginesContext) and opens runs, runtime and the paging RPCs.
  { tab: "APM", reads: [
    { name: "runsFeed", kind: "sub", token: "runsFeed", file: "client/Apm.tsx" },
    { name: "runtimeFeed", kind: "sub", token: "runtimeFeed", file: "client/Apm.tsx" },
    { name: "attentionPage", kind: "rpc", token: "attentionPage", file: "client/useRunsPaging.ts", startedBy: "client/RunsMore.tsx" },
    { name: "runsPage", kind: "rpc", token: "runsPage", file: "client/useRunsPaging.ts", startedBy: "client/RunsMore.tsx" },
  ] },
  { tab: "Stats", reads: [
    { name: "agentStats", kind: "rpc", token: "agentStats", file: "client/Stats.tsx" },
    { name: "statsCheckouts", kind: "rpc", token: "statsCheckouts", file: "client/Stats.tsx" },
  ] },
  { tab: "Docs", reads: [
    { name: "docsList", kind: "rpc", token: "docsList", file: "client/Docs.tsx" },
  ] },
  // The two settings pages, one row each: the APM config page (Screen.tsx panel "apm-config") and About (a button of the
  // Settings screen). The Settings screen itself starts only requestProviders, which is not timed (see NOT_TIMED).
  { tab: "APM config", reads: [
    { name: "configGet", kind: "rpc", token: "configGet", file: "client/settings-reads.ts", startedBy: "client/Screen.tsx" },
  ] },
  // The permission panel of the same page: it reads the lists when it opens (Settings › Permissions opens it at once,
  // the APM view opens it on a press), so the APM config row stays small.
  { tab: "APM permissions", reads: [
    { name: "permissionsGet", kind: "rpc", token: "permissionsGet", file: "client/ApmSettings.tsx", startedBy: "client/Screen.tsx" },
  ] },
  { tab: "About", reads: [
    { name: "repoWorkflows", kind: "rpc", token: "repoWorkflows", file: "client/About.tsx", startedBy: "client/SettingsView.tsx" },
  ] },
];

// The read whose answer is the first content of a tab, by preference: the first of the list that gave a time in a run.
// Tasks draws the local preview as soon as `boardIssuePreview` answers; a ref that lacks it draws its first cards from
// `boardIssues`, so a `--ref` run compares the first content of each side. Every read of the tab still runs and counts.
export const FIRST_CONTENT = { Tasks: ["boardIssuePreview", "boardIssues"] };

// The reads that go through the warm worker (server/apm.ts `deps.read`). After a cold pass that ran one of them, a live
// worker must exist; if it does not, the reads fell back to one CLI run each and the run says so.
export const WORKER_READS = new Set(["engineStatus", "inbox", "forYouFeed", "runsFeed", "runtimeFeed", "sidebarSummary", "attentionPage", "runsPage", "configGet", "permissionsGet", "supervisorSummary"]);

// Reads that a tab starts and the script does not time, each with its reason. They are listed so the list stays whole.
export const NOT_TIMED = [
  { name: "lineChanged", file: "client/AgentsTab.tsx", why: "a subscription that sends nothing at open (server/apm.ts watchLine)" },
  { name: "boardChanges", file: "client/Screen.tsx", why: "a webhook event feed with no data read" },
  { name: "webhookStatus", file: "client/useWebhookStatus.ts", why: "an in-process status of the webhook listener, no read; one shared query (useWebhookStatus) for every reader" },
  { name: "requestsFeed", file: "client/Requests.tsx", why: "always open (RequestsProvider); the handler needs a Paseo connection to list the requests, which the script does not start" },
  { name: "requestProviders", file: "client/SettingsView.tsx", why: "the one read of the Settings screen; it lists the agent providers through a Paseo connection, which the script does not start" },
];

/** The reads of one tab; the shell is the tab "Shell". */
export const readsOfTab = (tab) => (tab === "Shell" ? SHELL : TABS.find((t) => t.tab === tab)?.reads ?? []);

/** Every tab the script times, the shell first. */
export const TAB_NAMES = ["Shell", ...TABS.map((t) => t.tab)];
