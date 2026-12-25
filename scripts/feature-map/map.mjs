// The board's feature map: one shared name for every view and control of the client. Skills, issues, PRs and the
// screenshots artifact name a feature as `<view> › <name>`; docs/board-feature-map.md is generated from this file
// (`node scripts/feature-map/render.mjs`) and test/board-feature-map.test.mjs fails when the client and this map differ.
//
// A group is one component of client/<file>: `view` is its name, `sheets` the sheets and dialogs it opens (views of their
// own), `controls` the buttons, fields, switches, pickers and menus it holds. An entry is `[name, match, count?]`:
//   match  the site's accessible-name source as scripts/feature-map/scan.mjs reads it: the `a11y`, `accessibilityLabel`,
//          `label`, `title` or `placeholder` prop, else its first text. A template literal gives its text before the first
//          `${`; any other expression gives its source text, in braces. A site with no such prop matches "(no label)".
//   count  how many sites in that component share the match (default 1), e.g. one Cancel per sheet.
// A new view or control needs an entry here; a client change that moves a name needs its match updated.
// To add one: give the site an accessible name in the client, add the entry, run the render command and commit both.

export const GROUPS = [
  // ── Board shell ──────────────────────────────────────────────
  { view: "Board", file: "Screen.tsx", component: "ApmScreen", controls: [["Reset APM settings", "Reset APM settings"]] },
  { view: "Toolbar", file: "Screen.tsx", component: "Toolbar", controls: [["Refresh", "Refresh"], ["Settings", "Settings"], ["View tabs", "Views"]] },
  {
    view: "Repository title", file: "RepoTitle.tsx", component: "RepoTitle", sheets: [["Repository sheet", "Repository"]],
    controls: [["Repository", "Repository: "], ["Repository choice", "{r}"]],
  },
  { view: "Onboarding", file: "SettingsView.tsx", component: "Onboarding", controls: [["Connect repository", '{t("settings.board.connectA11y")}']] },

  // ── Tasks ────────────────────────────────────────────────────
  { view: "Tasks", file: "TaskBoard.tsx", component: "TaskBoard", sheets: [["Move sheet", "{picking ? `#${picking.number}` : \"Move\"}"]], controls: [["Move target", "{columnTitle(s)}"], ["Move sheet action", "{`${a.label} #${picking.number}`}"]] },
  { view: "Block dialog", file: "TaskBoard.tsx", component: "BlockBody", sheets: [["Block dialog", "Block "]], controls: [["Cancel", "Cancel"], ["Block", "Block issue "]] },
  { view: "Multiline field", file: "TaskBoard.tsx", component: "Multiline", controls: [["Text field", "{label}"]] },
  {
    view: "Task card", file: "TaskBoard.tsx", component: "IssueCard",
    controls: [["Move", "Move #"], ["Primary action", "{primaryA11y}"]],
  },
  // The epic's block on a task card: progress and item rows only, no control.
  { view: "Epic line", file: "WaitingChip.tsx", component: "EpicLine", controls: [] },
  { view: "Blocked preview", file: "TaskBoard.tsx", component: "BlockedPreview", controls: [["Open blocked reason", "Blocked "]] },
  {
    view: "Blocked sheet", file: "TaskBoard.tsx", component: "BlockedSheet", sheets: [["Blocked sheet", "{issue ? `${issue.title} ${refOf(issue, multi)}` : \"Blocked\"}"]],
    controls: [["Show more or less", "{more ? \"Show less\" : \"Show more\"}"], ["Open on GitHub", "Open on GitHub"], ["Reply", "Reply on #", 2]],
  },
  { view: "Run work buttons", file: "WorkClose.tsx", component: "RunWorkButtons", controls: [["Resume", "Resume #"], ["Pause", "Pause #"], ["Close", "Close #"]] },
  {
    view: "Close dialog", file: "WorkClose.tsx", component: "CloseWorkBody", sheets: [["Close dialog", "Close #"]],
    controls: [["Reason", "Reason"], ["Cancel", "Cancel"], ["Close for good", "Close #"]],
  },

  {
    view: "Hand back sheet", file: "HandBack.tsx", component: "HandBackBody", sheets: [["Hand back sheet", "Hand back #"]],
    controls: [["Agent", "Agent "], ["Agent ID", "Agent ID"], ["Cancel", "Cancel"], ["Hand back", "{`${label} #${target.number}`}"]],
  },

  // ── For you (view id "reviews") ──────────────────────────────────────────────────
  { view: "In flight", file: "InFlight.tsx", component: "InFlight", controls: [["Collapse or expand", "{shown ? \"Collapse In flight\" : \"Expand In flight\"}"]] },
  { view: "In flight row", file: "InFlight.tsx", component: "InFlightRowView", controls: [["Open agent, review or GitHub", "{label}"]] },
  { view: "Recently merged", file: "RecentlyMerged.tsx", component: "RecentlyMerged", controls: [["Collapse or expand", "{shown ? \"Collapse Recently merged\" : \"Expand Recently merged\"}"]] },
  { view: "Recently merged pager", file: "RecentlyMerged.tsx", component: "Pager", controls: [["Newer or older merges", "{label}"]] },
  { view: "Recently merged row", file: "RecentlyMerged.tsx", component: "MergedRowView", controls: [["Open merged PR on GitHub", "{label}"]] },
  { view: "PR preview", file: "ReviewBoard.tsx", component: "PrPreviewList", controls: [["Open PR on GitHub", "Open PR #"]] },
  { view: "For you", file: "ProvidersPanel.tsx", component: "ProvidersPanel", controls: [["Active profile", "Profile "], ["Providers", '{inherited ? `Resume ${target} for ${key}` : `${verb} ${key}`}']] },
  { view: "Supervisor today", file: "SupervisorDay.tsx", component: "SupervisorDay", controls: [["Open defect list", "Supervisor today: "]] },
  { view: "Supervisor defects", file: "SupervisorDay.tsx", component: "DefectsSheet", sheets: [["Defects sheet", "Supervisor defects today"]], controls: [["Open defect issue", "Open issue #"]] },
  { view: "For you", file: "QuotaMeters.tsx", component: "QuotaMeters", controls: [["Speed gauge", "{label}"]] },
  {
    view: "Review sheet", file: "ReviewBoard.tsx", component: "ReviewSheet", sheets: [["Review sheet", "{`${pr.title} ${refOf(pr, multi)}`}"]],
    controls: [
      ["Take over or hand back", "{pr.manual ? `Hand PR #${pr.number} back to APM` : `Take over PR #${pr.number} manually`}"],
      ["Cancel approval", "{design ? \"Cancel accepting\" : \"Cancel approval\"}"],
      ["Open PR", "Open PR #"],
      ["Approve", "{confirming ? confirm.confirmA11y : design ? `Accept design PR #${pr.number}` : `Approve PR #${pr.number}`}"],
      ["Revise", "Request changes on PR #"],
      ["Send", "Send changes requested on PR #"],
      ["Cancel revise", "Cancel revise"],    ],
  },
  { view: "More link", file: "ReviewBoard.tsx", component: "Summary", controls: [["More", "(no label)", 2], ["Read full description", "Read the full description on GitHub"]] },
  { view: "Check row", file: "SettingsView.tsx", component: "CheckRow", controls: [["Check", "{label}"]] },
  { view: "Title link", file: "Board.tsx", component: "TitleLink", controls: [["Open", "{label}"]] },

  // ── Board columns ────────────────────────────────────────────
  // The one error-with-Retry of every view that waits on a subscription (docs/board.md, Loading): Needs you, Providers,
  // Engine, Runtime, Runs, Tasks, the Agents line and Requests show it in place of their skeleton.
  { view: "Feed loading", file: "FeedGate.tsx", component: "FeedRetry", controls: [["Retry", "Retry "]] },
  { view: "Columns", file: "Board.tsx", component: "Board", controls: [["Column", "{col.name && col.name !== col.title ? col.name : undefined}"], ["Open repository", "Open "]] },
  { view: "Column tabs", file: "Board.tsx", component: "Pills", controls: [["Column tab", "(no label)"]] },

  // ── Needs you ────────────────────────────────────────────────
  // One group for each card kind (client/NeedsYou.tsx); a name stays unique inside the view.
  { view: "Needs you", file: "NeedsYou.tsx", component: "FilterRow", controls: [["Filter chip", "{`${chip.label}, ${chip.count}`}"]] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "PrCard", controls: [["Review PR", "Review PR #"]] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "MergeHoldCard", controls: [["Open review", "Open review of PR #"]] },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "PermissionCard",
    controls: [
      ["Deny", "Deny: "], ["Allow once", "Allow once: "],
      ["Always allow", "{always ? `Confirm: always allow ${q.pattern} for the ${q.role} in all profiles` : `Always allow: ${q.pattern}`}"],
      ["Cancel", "Cancel"],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "DecisionCard",
    controls: [
      ["Answer", "Answer ", 2], ["Workflow answer", "{a11y}", 2], ["Show or hide actions", "{`${menuOpen ? \"Hide\" : \"Show\"} actions for ${d.id}`}"], ["Details", "{`${detailsOpen ? \"Hide\" : \"Show\"} details for ${d.id}`}"],
      ["Start discussion", "Start discussion for "], ["Open chat", "Open chat for "], ["Confirm", "Confirm ", 2],
      ["Action info", "What "],
      ["Note", "{noteLabel}"], ["Send note", "Send "], ["Cancel note", "Cancel the note for "],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "QuestionCard",
    controls: [
      ["Question option", "{`${item.multiSelect ? \"Toggle\" : \"Select\"} ${opt.label} for ${item.question}`}"],
      ["Custom answer", "Custom answer for "],
      ["Send answer", "Send answer for "],
      ["Open question chat", "Open chat for "],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "IntakeButtons",
    controls: [
      ["File issue", "File ", 2], ["Edit issue", "Edit "], ["Cancel edit", "Cancel the edit"],
      ["Decline issue", "Decline ", 2], ["Cancel decline", "Cancel the decline"],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "IntakeCard",
    controls: [["Show or hide body", "{st.full ? \"Show less of the body\" : \"Show all of the body\"}"], ["Edit field", "{label}"]],
  },

  // ── Requests ─────────────────────────────────────────────────
  { view: "New request sheet", file: "Requests.tsx", component: "ComposeSheet", sheets: [["New request sheet", "New request"]] },
  {
    view: "New request form", file: "Requests.tsx", component: "ComposeBody",
    controls: [
      ["Repository", "{p.repo ? `Repository: ${p.repo}. Change` : \"Repository: none selected. Choose a repository\"}"], ["Repository choice", "{r}"],
      ["Drafting agent", "Drafting agent: "], ["Drafting agent choice", "{o.label}"],
      ["Request text", "Your request"], ["Add images", "Add images (or paste or drop them)"], ["Draft request", "Draft request"],
    ],
  },
  { view: "Request preview sheet", file: "Requests.tsx", component: "PreviewSheet", sheets: [["Request preview sheet", "Preview request"]] },
  {
    view: "Request preview", file: "Requests.tsx", component: "PreviewBody",
    controls: [["Draft feedback", "Feedback for the draft"], ["Regenerate draft", "Regenerate draft from feedback"], ["Discard draft", "Discard draft without filing"], ["File issue", '{p.done ? "Issue filed" : filing ? "Filing issue on GitHub" : "Confirm and file issue on GitHub"}']],
  },
  { view: "Request toast", file: "Requests.tsx", component: "RequestToast", controls: [["Toast", "{a11y}"], ["Dismiss", "Dismiss"]] },
  { view: "Requests indicator", file: "Requests.tsx", component: "RequestsIndicator", controls: [["Indicator", "{label}", 2], ["Open requests", "Requests: "]] },
  { view: "Requests sheet", file: "Requests.tsx", component: "RequestsListOpen", sheets: [["Requests sheet", "Requests"]], controls: [["New request", "New request"]] },
  {
    view: "Request row", file: "Requests.tsx", component: "RequestRowCard",
    controls: [
      ["Open draft preview", "Open draft preview"], ["Discard draft", "Discard draft"], ["Preview draft", "Preview draft before filing"],
      ["Change", "Change #"], ["Close", "Close #"], ["Set type", "Set #"], ["Open", "Open #", 2], ["Edit", "Edit the request"], ["Retry", "Retry the request"], ["Clear", "Clear the failed request"],
    ],
  },
  {
    view: "Requests list", file: "Requests.tsx", component: "RequestsListBody",
    controls: [["Submitted requests", "Submitted requests, "], ["Refresh", "Refresh submitted statuses"], ["Previous page", "Previous submitted requests page"], ["Next page", "Next submitted requests page"]],
  },
  { view: "Request status card", file: "Requests.tsx", component: "IssueCardItem", controls: [["Open", "(no label)"]] },
  { view: "Image thumbnails", file: "images.tsx", component: "Thumb", controls: [["Remove image", "Remove image "]] },

  // ── APM ──────────────────────────────────────────────────────
  { view: "Supervisor outbox", file: "SupervisorOutbox.tsx", component: "SupervisorOutbox", controls: [["Outbox button", "{label}"]], sheets: [["Outbox sheet", "Outbox"]] },
  { view: "APM row", file: "panel-kit.tsx", component: "Row", controls: [["Row", "{p.label}"]] },
  { view: "Engine banners", file: "EngineBanners.tsx", component: "EngineBanners", controls: [["Copy the fix", "Copy the fix"], ["Create new supervisor", "Create a new supervisor with autopilot rights"], ["Bind this chat", "Give autopilot rights to the chat that claimed the supervisor"]] },
  {
    view: "Engine control", file: "EnginePanel.tsx", component: "EngineActions",
    controls: [["On/off menu", "Engine on/off menu"], ["Tick now", "Tick the engine now"], ["Start supervisor", "Start the supervisor agent"], ["Set up APM", "How to set up APM here"], ["Open supervisor", "Open the supervisor's conversation"]],
  },
  { view: "Engine control", file: "EnginePanel.tsx", component: "EngineBody", sheets: [["Set up APM sheet", "Set up APM here"]], controls: [["Copy command", "Copy command"]] },
  { view: "Engine control", file: "EngineControl.tsx", component: "EngineControlSheet", sheets: [["Engine control sheet", "{SHEET_TITLES[step]}"]] },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "MenuStep",
    controls: [["No new work","{PAUSE_STEPS[\"no-new\"].title}"], ["Drain", "{PAUSE_STEPS.drain.title}"], ["Stop now", "{PAUSE_STEPS.stop.title}"], ["Resume", "Resume"]],
  },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "PausePanel",
    controls: [["Pause reason", "{cfg.reasonLabel}"], ["Resume automatically", "(no label)"], ["Back to menu", "Back to menu"], ["Confirm pause", "{cfg.a11y}"]],
  },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "ResumeStep",
    controls: [["Close", "Close engine control"], ["Resume engine", "Resume engine", 2], ["Resume without restarting", "Resume without restarting stopped runs"]],
  },
  { view: "Supervisor mode", file: "SupervisorMode.tsx", component: "SupervisorModeSwitch", controls: [["Switch mode", "Supervisor mode "]] },
  {
    view: "Non-blocking mode", file: "NonBlockingControl.tsx", component: "NonBlockingControl",
    controls: [["Toggle", "Toggle Non-blocking mode"], ["Wait threshold", "Non-blocking wait threshold"], ["Apply wait", "Apply non-blocking wait threshold"]],
  },
  { view: "Task brief", file: "TaskBrief.tsx", component: "TaskBrief", sheets: [["Task brief", "{t?.title ?? \"Run\"}"]] },
  { view: "Task brief", file: "TaskBrief.tsx", component: "HandOff", controls: [["Hand off", "Hand off "]] },
  {
    view: "Task brief", file: "TaskBrief.tsx", component: "RunButtons",
    controls: [["Retry", "Retry "], ["Open agent", "Open the agent's conversation"], ["Confirm cancel", "Confirm cancel"], ["Keep run", "Keep the run"], ["Cancel", "Cancel "]],
  },
  { view: "Runs", file: "RunsMore.tsx", component: "RunsMore", controls: [["Show more", "Show "]] },
  { view: "Runs", file: "RunSlots.tsx", component: "RoleGroup", controls: [["Change capacity", "Change "]] },
  { view: "Runs", file: "RunSlots.tsx", component: "Cell", controls: [["Slot", "Run "]] },
  { view: "Runs", file: "RunSlots.tsx", component: "EndedCell", controls: [["Ended run", "Ended run "]] },
  { view: "Run card", file: "RunSlots.tsx", component: "Card", sheets: [["Run card", "{name}"]], controls: [["Open run", "Open run details for "], ["Open conversation", "Open the agent's conversation"], ["Card", "{menuLabel}"]] },
  { view: "Runtime", file: "ApmSide.tsx", component: "Runtime", controls: [["Extend", "Extend "], ["Override action", "{`${runtimeAction(e)}: ${runtimeWhat(e)}`}"]] },
  { view: "Agent row", file: "Agents.tsx", component: "AgentRow", controls: [["Agent", "{label}", 2], ["Show all agents", "{`${list.length} agents on ${refText}, show all`}"]] },
  { view: "Agent profile", file: "Agents.tsx", component: "AgentProfile", sheets: [["Agent profile sheet", "Agent profile"]], controls: [["Open agent", "{agentLabel(a, p.refText, true)}"]] },
  { view: "Agents sheet", file: "Agents.tsx", component: "AgentsSheet", sheets: [["Agents sheet", "{p.title}"]] },
  { view: "Agents list", file: "Agents.tsx", component: "AgentListRow", controls: [["Agent", "{profileLabel(a, refText)}"]] },
  { view: "Agents title row", file: "AgentsTab.tsx", component: "AgentsTab", controls: [["Mode", "Agents mode"]] },
  { view: "Agents title row", file: "AgentsLine.tsx", component: "Line", controls: [["Full screen", "{p.full ? \"Exit full screen\" : \"Full screen\"}"]] },
  { view: "Booth", file: "AgentsLine.tsx", component: "Booth", controls: [["Open agent", "{`${agentWho(a, \"the repository\")}, ${stateWord(a)}. Open`}"]] },
  { view: "Booth", file: "AgentsLine.tsx", component: "SupervisorRobot", controls: [["Open supervisor", "{`${label}. Open its conversation`}"], ["Open supervisor profile", "{`${label}. Open profile`}"]] },
  { view: "Station column", file: "AgentsLine.tsx", component: "StationColumn", controls: [["Full station names", "{full ? \"Stations, full names. Press to shorten\" : \"Stations. Press for full names\"}"]] },
  { view: "Crate rider", file: "AgentsLine.tsx", component: "CrateRider", controls: [["Open", "{`${label}. Open`}"]] },
  { view: "Crate rider", file: "AgentsLine.tsx", component: "Rider", controls: [["Open robot", "{label}"]] },
  { view: "Lane head", file: "AgentsLine.tsx", component: "Lane", controls: [["Open task brief", "{[[`#${c.issue}`, c.title].filter(Boolean).join(\" \"), idleText(c), \"Open task brief\"].filter(Boolean).join(\". \")}"]] },
  { view: "Planned area", file: "AgentsLine.tsx", component: "PlannedToggle", controls: [["Planned toggle", "Planned, "]], note: "A lane that finishes Plan fades out and moves to the toggle (area collapsed) or glides to its slot (area open). With reduced motion, it changes place at once." },
  { view: "Ship belt", file: "ShipBelt.tsx", component: "ShipCrate", controls: [["Open shipped crate", "{`${label}. Open`}"]], note: "When a crate ships and its drop ends, the belt adds a purple crate. At the same time, the shipped lane moves left and fades out, and the lanes to its right close the gap. With reduced motion, each exit is a plain state change." },
  { view: "Agents footer", file: "AgentsLine.tsx", component: "HistoryFooter", controls: [["Issue history issue number", "Issue history issue number"], ["Open issue history", "Open issue history"]] },
  {
    view: "Already-running dialog", file: "AlreadyRunningDialog.tsx", component: "AlreadyRunningBody", sheets: [["Already-running dialog", "Implementer already running"]],
    controls: [["Cancel", "Cancel"], ["Open run", "Open run "], ["Open agent", "Open agent for #"]],
  },

  // ── APM settings ─────────────────────────────────────────────
  { view: "APM configuration", file: "ApmSettings.tsx", component: "ApmConfigPage", controls: [["Back", '{focus === "profile" ? t("settings.apm.backForYouA11y") : t("settings.apm.backApmA11y")}'], ["Discard", '{t("settings.apm.discardA11y")}'], ["Review and save", '{t("settings.apm.reviewA11y")}']] },
  {
    view: "Discard edits dialog", file: "ApmSettings.tsx", component: "DiscardEditsDialog", sheets: [["Discard edits dialog", '{t("settings.apm.discardTitle", { count: leaving?.n ?? 0 })}']],
    controls: [["Keep editing", '{t("settings.apm.keepEditing")}'], ["Discard", '{action ?? t("settings.apm.discardLeave")}']],
  },
  {
    view: "Profiles", file: "ApmSettings.tsx", component: "Profiles",
    sheets: [["Profile sheet", '{t("settings.apm.profile")}'], ["Switch profile sheet", '{switching ? t("settings.apm.switchTitle", { name: switching }) : t("settings.apm.switchProfile")}']],
    controls: [
      ["Compare", '{t("settings.apm.diffA11y")}'], ["New profile", '{t("settings.apm.newA11y")}'], ["Profile", '{t("settings.apm.profileSwitchA11y", { name: view.profile ?? t("settings.apm.profileNone") })}'], ["Profile choice", "{p.name}"],
      ["Create from template", '{t("settings.apm.createFromTemplate", { name: p.name.replace(/^repo:/, "") })}'], ["Suggest as template", '{t("settings.apm.suggest")}'], ["Cancel switch", '{t("common.cancel")}'], ["Switch", '{t("settings.apm.switchTo", { name: switching ?? "" })}'],
      ["Let dropped providers finish", '{t("settings.apm.drainA11y")}'],
    ],
  },
  { view: "Profile diff", file: "ApmSettings.tsx", component: "DiffSheet", sheets: [["Profile diff sheet", '{t("settings.apm.diffTitle", { name: view.profile ?? "" })}']], controls: [["Compare with", "(no label)"]] },
  {
    view: "New profile sheet", file: "ApmSettings.tsx", component: "NewProfileBody", sheets: [["New profile sheet", '{t("settings.apm.newA11y")}']],
    controls: [["Name", '{t("settings.apm.profileName")}'], ["Empty", '{t("settings.apm.empty")}'], ["Template", '{p.kind === "template" ? t("settings.apm.templateName", { name: p.name.replace(/^repo:/, "") }) : p.name}'], ["Cancel", '{t("common.cancel")}'], ["Create", '{t("settings.apm.createA11y")}']],
  },
  { view: "Overrides strip", file: "ApmSettings.tsx", component: "OverridesStrip", controls: [["Remove override", '{t("settings.apm.removeA11y", { key: e.key ?? "" })}']] },
  { view: "Setting menu trigger", file: "ApmSettings.tsx", component: "MenuTrigger", controls: [["Menu", "{label}"]] },
  {
    view: "Capacity quick controls", file: "ApmSettings.tsx", component: "CapacityRow",
    controls: [["Step value", "{t(label, { key: row.key })}"], ["Override for a while", '{t("settings.apm.overrideKeyA11y", { key: row.key })}']],
  },
  { view: "Setting value row", file: "ApmSettings.tsx", component: "ValueRow", controls: [["Value", "{row.key}", 2]] },
  {
    view: "Setting menu", file: "ApmSettings.tsx", component: "RowMenu",
    sheets: [["Setting value sheet", '{r?.key ?? t("settings.apm.value")}']],
    controls: [
      ["Menu", '{r ? t("settings.apm.actionsFor", { key: r.key }) : t("settings.apm.actions")}'], ["Change in profile", '{p.view.profile ? t("settings.apm.changeInProfileNamed", { name: p.view.profile }) : t("settings.apm.changeInProfile")}'], ["Override for a while", '{t("settings.apm.overrideWhile")}'],
      ["Remove override or reset", '{r.source.layer === "runtime" ? t("settings.apm.removeOverride") : t("settings.apm.resetToBase")}'], ["Explain", '{t("settings.apm.explain")}'],
    ],
  },
  { view: "Explain sheet", file: "ApmSettings.tsx", component: "ExplainSheet", sheets: [["Explain sheet", '{k ? t("settings.apm.explainKey", { key: k }) : t("settings.apm.explain")}']] },
  { view: "Grants", file: "ApmSettings.tsx", component: "Grants", controls: [["Revoke", '{t("settings.apm.revokeA11y", { role: g.role, pattern: g.pattern })}']] },
  {
    view: "Save dialog", file: "ApmSettings.tsx", component: "SaveDialog",
    sheets: [["Save dialog", '{done ? t("settings.apm.savedTo", { name }) : t("settings.apm.saveTitle", { count: keys.length, name })}']],
    controls: [["Close", '{t("common.close")}'], ["Cancel", '{t("common.cancel")}'], ["Save", '{t("settings.apm.saveTo", { name })}']],
  },
  {
    view: "Override dialog", file: "ApmSettings.tsx", component: "OverrideBody", sheets: [["Override dialog", '{t("settings.apm.overrideTitle")}']],
    controls: [["New value", '{t("settings.apm.newValue")}'], ["Duration choice", "(no label)"], ["Custom duration", '{t("settings.apm.customDuration")}'], ["Reason", '{t("settings.apm.reason")}'], ["Cancel", '{t("common.cancel")}'], ["Apply", "{label}"]],
  },

  // ── Sidebar ──────────────────────────────────────────────────
  { view: "Rich sidebar", file: "Sidebar.tsx", component: "RichSidebar", controls: [["Engine and supervisor", "{state}"], ["Retry", "Retry the sidebar summary"], ["Count", "{`${t.label} ${t.value}`}"], ["Today", "{today}"], ["New request", "New request"]] },

  // ── Settings ─────────────────────────────────────────────────
  {
    view: "Settings", file: "SettingsView.tsx", component: "SettingsView",
    controls: [["Open About", '{t("settings.board.aboutA11y")}']],
  },
  { view: "Settings", file: "SettingsView.tsx", component: "BoardSettings", controls: [["Rich sidebar", '{t("settings.board.richSidebar")}'], ["Notifications", '{t("settings.board.notifications")}'], ["Open the notification events", '{t("settings.board.openNotifications", { repo })}'], ["Discard", '{t("settings.board.discardA11y")}'], ["Save", '{t("settings.board.saveA11y")}']] },
  {
    view: "Notifications", file: "NotificationsView.tsx", component: "NotificationsView",
    controls: [["Back", '{t("settings.notifications.backA11y")}'], ["Channel of an event", '{t("settings.notifications.channelOf", { id: row.id })}']],
  },
  { view: "Notifications", file: "NotificationsView.tsx", component: "LogRow", controls: [["Show the card of an entry", "{label}"]] },
  {
    view: "GitHub settings", file: "GitHubFlow.tsx", component: "GitHubGroup", sheets: [["Account sheet", "GitHub account"]],
    controls: [
      ["Choose account", "Choose the GitHub account"], ["Typed account", "Account"], ["Use the active account", "Use the active gh account"], ["Account choice", "{a.login}"],
      ["Path to gh (repair step and Advanced)", "{label}"], ["Check again", "Check again for gh"], ["Show or hide Advanced", "{showAdvanced ? \"Hide gh Advanced\" : \"Show gh Advanced\"}"],
      ["Check path", "Check this gh path"],
    ],
  },
  { view: "Live updates row", file: "LiveUpdates.tsx", component: "LiveUpdatesRow", controls: [["Set up, repair or manage", "{t(ACTION[action].a11yKey)}"]] },
  {
    view: "Live updates flow", file: "LiveUpdates.tsx", component: "LiveUpdatesFlow",
    controls: [
      ["Back", '{t("settings.live.backA11y")}'], ["Live updates", '{t("settings.live.title")}'], ["Payload URL", '{t("settings.live.payloadUrl")}'], ["Add the path", '{t("settings.live.addPathA11y")}'], ["Secret", '{t("settings.live.secret")}'],
      ["Generate or replace secret", '{sure ? t("settings.live.replaceA11y") : t("settings.live.generateA11y")}'], ["Keep secret", '{t("settings.live.keepSecretA11y")}'], ["Copy secret", '{t("settings.live.copySecretA11y")}'],
      ["Copy command", '{t("settings.live.copyCommandA11y", { repo })}'], ["Change port", '{t("settings.live.changePortA11y")}'],
      ["Show or hide Advanced", '{advanced ? t("settings.live.hideAdvanced") : t("settings.live.showAdvanced")}'], ["Listen address", '{t("settings.live.listenAddress")}'], ["Port", '{t("settings.live.port")}'], ["Path", '{t("settings.live.path")}'],
      ["Discard", '{t("settings.live.discardA11y")}'], ["Save", '{t("settings.live.saveA11y")}'],
    ],
  },
  {
    view: "Settings", file: "SettingsView.tsx", component: "LanguageSettings", sheets: [["Language sheet", "{t(\"settings.language.row\")}"]],
    controls: [["Language", "{t(\"settings.language.choose\")}"], ["Language choice", "{l.name}"]],
  },
  {
    view: "Request settings", file: "SettingsView.tsx", component: "RequestSettings", sheets: [["Drafting choice sheet", '{picking === "model" ? t("settings.board.model") : t("settings.board.draftingAgent")}']],
    controls: [["Automatic", '{t("settings.board.automatic")}'], ["Drafting agent", '{t("settings.board.chooseAgentA11y")}'], ["Drafting model", '{t("settings.board.chooseModelA11y")}'], ["Agent choice", "{x.label}"], ["Provider default", '{t("settings.board.providerDefault")}'], ["Model choice", "{m.label}"]],
  },
  { view: "About", file: "About.tsx", component: "About", controls: [["Back", '{t("settings.about.backA11y")}'], ["Refresh", '{t("settings.about.refreshA11y")}'], ["Copy diagnostics", '{t("settings.about.copy")}']] },
  { view: "About line", file: "About.tsx", component: "AboutLine", controls: [["Repair", "{t(fix.a11yKey)}"]] },
  { view: "Workflows", file: "About.tsx", component: "Workflows", controls: [["Open workflow", '{t("settings.about.openFile", { file: w.file, repo: w.repo })}']] },
  { view: "Repository field", file: "SettingsView.tsx", component: "RepoField", controls: [["Repositories", '{value.length ? t("settings.board.reposChange", { repos: value.join(", ") }) : t("settings.board.chooseRepos")}']] },
  {
    view: "Repository picker", file: "SettingsView.tsx", component: "RepoPickerOpen", sheets: [["Repository picker sheet", '{t("settings.board.chooseRepos")}']],
    controls: [["Search", '{t("settings.board.searchA11y")}'], ["Done", '{t("settings.board.doneSelected", { count: sel.length })}'], ["Add", '{t("settings.board.add", { name: typed })}']],
  },

  // ── Stats ────────────────────────────────────────────────────
  {
    view: "Stats", file: "Stats.tsx", component: "StatsView",
    controls: [
      ["Choose checkout", "Choose checkout"], ["Window", "Window"], ["Window toggle", "{WINDOW_TEXT[next].show}"], ["Show 30 days", "{WINDOW_TEXT[\"30d\"].show}"],
    ],
  },
  // ── Docs ─────────────────────────────────────────────────────
  { view: "Docs", file: "Docs.tsx", component: "DocsView", controls: [["Back to files", "Back to the file list"]] },
  { view: "Docs file list", file: "Docs.tsx", component: "FileList", controls: [["Open file", "Open "]] },
  {
    view: "Stats checkout", file: "Stats.tsx", component: "CheckoutRow",
    controls: [["Change", "Change checkout"], ["Checkout path", "Checkout path of "], ["Save", "Save the checkout path"], ["Use found", "Clear the path and use the checkout found"], ["Cancel", "Cancel"]],
  },
];

// The flat entries the test and the renderer use: { name, kind, view, file, component, match, count }.
export const FEATURES = GROUPS.flatMap((g) => [
  ...(g.sheets ?? []).map(([name, match, count = 1]) => ({ name, kind: "view", view: g.view, file: g.file, component: g.component, match, count })),
  ...(g.controls ?? []).map(([name, match, count = 1]) => ({ name: `${g.view} › ${name}`, kind: "control", view: g.view, file: g.file, component: g.component, match, count })),
]);
