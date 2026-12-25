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
  { view: "Onboarding", file: "SettingsView.tsx", component: "Onboarding", controls: [["Connect repository", "Connect repository"]] },

  // ── Tasks ────────────────────────────────────────────────────
  { view: "Tasks", file: "TaskBoard.tsx", component: "TaskBoard", sheets: [["Move sheet", "{picking ? `#${picking.number}` : t(\"tasks.move.title\")}"]], controls: [["Move target", "{columnTitle(s)}"], ["Move sheet action", "{`${t.message({ key: SHEET_ACTION_KEYS[a.kind] }, a.label)} #${picking.number}`}"]] },
  { view: "Block dialog", file: "TaskBoard.tsx", component: "BlockBody", sheets: [["Block dialog", "{t(\"tasks.block.title\", { ref: refOf(target, multi) })}"]], controls: [["Cancel", "{t(\"common.cancel\")}"], ["Block", "{t(\"tasks.block.a11y\", { ref: refOf(target, multi) })}"]] },
  { view: "Multiline field", file: "TaskBoard.tsx", component: "Multiline", controls: [["Text field", "{label}"]] },
  {
    view: "Task card", file: "TaskBoard.tsx", component: "IssueCard",
    controls: [["Move", "{t(\"tasks.card.moveA11y\", { number: issue.number })}"], ["Primary action", "{primaryA11y}"]],
  },
  // The epic's block on a task card: progress and item rows only, no control.
  { view: "Epic line", file: "WaitingChip.tsx", component: "EpicLine", controls: [] },
  { view: "Blocked preview", file: "TaskBoard.tsx", component: "BlockedPreview", controls: [["Open blocked reason", "{t(\"tasks.blockedPreview.a11y\", { ref: refOf(issue, multi) })}"]] },
  {
    view: "Blocked sheet", file: "TaskBoard.tsx", component: "BlockedSheet", sheets: [["Blocked sheet", "{issue ? `${issue.title} ${refOf(issue, multi)}` : t(\"tasks.blocked.title\")}"]],
    controls: [["Show more or less", "{more ? t(\"common.showLess\") : t(\"common.showMore\")}"], ["Open on GitHub", "{t(\"common.openOnGithub\")}"], ["Reply", "{t(\"tasks.reply.a11y\", { number: issue.number })}"], ["Reply and unblock", "{t(\"tasks.reply.unblockA11y\", { number: issue.number, state: unblockTo })}"]],
  },
  { view: "Run work buttons", file: "WorkClose.tsx", component: "RunWorkButtons", controls: [["Resume", '{t("review.work.resume", { n: issue })}'], ["Pause", '{t("review.work.pause", { n: issue })}'], ["Close", '{t("review.work.close", { n: issue })}']] },
  {
    view: "Close dialog", file: "WorkClose.tsx", component: "CloseWorkBody", sheets: [["Close dialog", '{t("review.work.close", { n: target.issue })}']],
    controls: [["Reason", '{t("common.reason")}'], ["Cancel", '{t("common.cancel")}'], ["Close for good", '{t("review.work.closeForGood", { n: target.issue })}']],
  },

  {
    view: "Hand back sheet", file: "HandBack.tsx", component: "HandBackBody", sheets: [["Hand back sheet", '{t("review.handBack.title", { n: target.number })}']],
    controls: [["Agent", '{t("review.handBack.agent", { name: s.title ?? s.agentId })}'], ["Agent ID", '{t("review.handBack.agentId")}'], ["Cancel", '{t("common.cancel")}'], ["Hand back", '{t("review.handBack.a11y", { label, n: target.number })}']],
  },

  // ── For you (view id "reviews") ──────────────────────────────────────────────────
  { view: "In flight", file: "InFlight.tsx", component: "InFlight", controls: [["Collapse or expand", '{shown ? t("inFlight.collapse") : t("inFlight.expand")}']] },
  { view: "In flight row", file: "InFlight.tsx", component: "InFlightRowView", controls: [["Open agent, review or GitHub", "{label}"]] },
  { view: "Recently merged", file: "RecentlyMerged.tsx", component: "RecentlyMerged", controls: [["Collapse or expand", '{shown ? t("merged.collapse") : t("merged.expand")}']] },
  { view: "Recently merged pager", file: "RecentlyMerged.tsx", component: "Pager", controls: [["Newer or older merges", "{label}"]] },
  { view: "Recently merged row", file: "RecentlyMerged.tsx", component: "MergedRowView", controls: [["Open merged PR on GitHub", "{label}"]] },
  { view: "PR preview", file: "ReviewBoard.tsx", component: "PrPreviewList", controls: [["Open PR on GitHub", '{t("review.snapshot.open", { n: p.number, title: p.title })}']] },
  { view: "For you", file: "ProvidersPanel.tsx", component: "ProvidersPanel", controls: [["Active profile", '{t("engine.providers.profileLinkA11y", { profile })}'], ["Providers", '{inherited ? t("engine.providers.resumeInheritedA11y", { target, key }) : t("engine.providers.toggleA11y", { verb, key })}']] },
  { view: "Supervisor today", file: "SupervisorDay.tsx", component: "SupervisorDay", controls: [["Open defect list", '{t("supervisor.day.summary", { figures: supervisorFigures(day).map((f) => `${f.value} ${t(f.labelKey).toLowerCase()}`).join(", ") })}']] },
  { view: "Supervisor defects", file: "SupervisorDay.tsx", component: "DefectsSheet", sheets: [["Defects sheet", '{t("supervisor.day.defectsTitle")}']], controls: [["Open defect issue", '{t("supervisor.day.openIssue", { n: d.issue, title: d.title })}']] },
  { view: "For you", file: "QuotaMeters.tsx", component: "QuotaMeters", controls: [["Speed gauge", "{label}"]] },
  {
    view: "Review sheet", file: "ReviewBoard.tsx", component: "ReviewSheet", sheets: [["Review sheet", "{`${pr.title} ${refOf(pr, multi)}`}"]],
    controls: [
      ["Take over or hand back", '{pr.manual ? t("review.manual.handBackA11y", { n: pr.number }) : t("review.manual.takeOverA11y", { n: pr.number })}'],
      ["Cancel approval", '{t(design ? "review.sheet.cancelAccepting" : "review.sheet.cancelApproval")}'],
      ["Open PR", '{t("review.sheet.openGithubA11y", { n: pr.number })}'],
      ["Approve", '{confirming ? confirm.confirmA11y : t(design ? "review.sheet.acceptA11y" : "review.sheet.approveA11y", { n: pr.number })}'],
      ["Revise", '{t("review.sheet.reviseA11y", { n: pr.number })}'],
      ["Send", '{t("review.sheet.sendA11y", { n: pr.number })}'],
      ["Cancel revise", '{t("review.sheet.cancelRevise")}'],    ],
  },
  { view: "More link", file: "ReviewBoard.tsx", component: "Summary", controls: [["More", "(no label)", 2], ["Read full description", '{t("review.sheet.readFull")}']] },
  { view: "Check row", file: "SettingsView.tsx", component: "CheckRow", controls: [["Check", "{label}"]] },
  { view: "Title link", file: "Board.tsx", component: "TitleLink", controls: [["Open", "{label}"]] },

  // ── Board columns ────────────────────────────────────────────
  // The one error-with-Retry of every view that waits on a subscription (docs/board.md, Loading): Needs you, Providers,
  // Engine, Runtime, Runs, Tasks, the Agents line and Requests show it in place of their skeleton.
  { view: "Feed loading", file: "FeedGate.tsx", component: "FeedRetry", controls: [["Retry", "{t(\"common.retryWhat\", { what })}"]] },
  { view: "Columns", file: "Board.tsx", component: "Board", controls: [["Column", "{col.name && col.name !== col.title ? col.name : undefined}"], ["Open repository", "Open "]] },
  { view: "Column tabs", file: "Board.tsx", component: "Pills", controls: [["Column tab", "(no label)"]] },

  // ── Needs you ────────────────────────────────────────────────
  // One group for each card kind (client/NeedsYou.tsx); a name stays unique inside the view.
  { view: "Needs you", file: "NeedsYou.tsx", component: "FilterRow", controls: [["Filter chip", "{`${t(chip.labelKey)}, ${chip.count}`}"]] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "PrCard", controls: [["Review PR", '{t("needsYou.reviewPr", { n: it.pr })}']] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "MergeHoldCard", controls: [["Open review", '{t("needsYou.openReviewOf", { n: e.pr })}']] },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "PermissionCard",
    controls: [
      ["Deny", '{t("needsYou.permission.denyA11y", { subject: q.subject ?? "" })}'], ["Allow once", '{t("needsYou.permission.allowOnceA11y", { subject: q.subject ?? "" })}'],
      ["Always allow", '{always ? t("needsYou.permission.alwaysConfirmA11y", { pattern: q.pattern ?? "", role: q.role }) : t("needsYou.permission.alwaysA11y", { pattern: q.pattern ?? "" })}'],
      ["Cancel", '{t("common.cancel")}'],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "DecisionCard",
    controls: [
      ["Answer", '{t("needsYou.decision.answerA11y", { id: d.id, label: optionLabel(o), effect: renderedEffect(o) })}', 2], ["Workflow answer", "{a11y}", 2],
      ["Show or hide actions", '{t(menuOpen ? "needsYou.decision.hideActionsFor" : "needsYou.decision.showActionsFor", { id: d.id })}'], ["Details", '{t(detailsOpen ? "needsYou.decision.hideDetailsFor" : "needsYou.decision.showDetailsFor", { id: d.id })}'],
      ["Start discussion", '{t("needsYou.decision.startDiscussionFor", { id: d.id })}'], ["Open chat", '{t("needsYou.openChatFor", { name: d.id })}'], ["Confirm", '{t("needsYou.decision.confirmA11y", { id: d.id, label: optionLabel(o) })}', 2],
      ["Action info", '{t("needsYou.decision.whatDoes", { label: optionLabel(o) })}'],
      ["Note", "{noteLabel}"], ["Send note", '{t("needsYou.decision.sendFor", { label: notingLabel, id: d.id })}'], ["Cancel note", '{t("needsYou.decision.cancelNote", { id: d.id })}'],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "QuestionCard",
    controls: [
      ["Question option", '{t(item.multiSelect ? "needsYou.question.toggle" : "needsYou.question.select", { option: opt.label, question: shownQuestion(item.question) })}'],
      ["Custom answer", '{t("needsYou.question.customAnswer", { question: shownQuestion(item.question) })}'],
      ["Send answer", '{t("needsYou.question.sendA11y", { who })}'],
      ["Open question chat", '{t("needsYou.openChatFor", { name: who })}'],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "IntakeButtons",
    controls: [
      ["File issue", '{t("needsYou.intake.fileA11y", { who })}'], ["File edited issue", '{t("needsYou.intake.fileEditedA11y", { who })}'], ["Edit issue", '{t("needsYou.intake.editA11y", { who })}'], ["Cancel edit", '{t("needsYou.intake.cancelEdit")}'],
      ["Decline issue", '{t("needsYou.intake.declineA11y", { who })}', 2], ["Cancel decline", '{t("needsYou.intake.cancelDecline")}'],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "IntakeCard",
    controls: [["Show or hide body", "{toggle.a11y}"], ["Edit field", "{t(labelKey)}"]],
  },

  // ── Requests ─────────────────────────────────────────────────
  { view: "New request sheet", file: "Requests.tsx", component: "ComposeSheet", sheets: [["New request sheet", "{t(\"requests.compose.title\")}"]] },
  {
    view: "New request form", file: "Requests.tsx", component: "ComposeBody",
    controls: [
      ["Repository", "{p.repo ? t(\"requests.compose.repositoryA11y\", { repo: p.repo }) : t(\"requests.compose.repositoryNoneA11y\")}"], ["Repository choice", "{r}"],
      ["Drafting agent", "{t(\"requests.compose.agentA11y\", { label: shown.label })}"], ["Drafting agent choice", "{o.label}"],
      ["Request text", "{t(\"requests.compose.yourRequest\")}"], ["Add images", "{t(\"requests.compose.addImages\")}"], ["Draft request", "{t(\"requests.compose.draftA11y\")}"],
    ],
  },
  { view: "Request preview sheet", file: "Requests.tsx", component: "PreviewSheet", sheets: [["Request preview sheet", "{t(\"requests.preview.title\")}"]] },
  {
    view: "Request preview", file: "Requests.tsx", component: "PreviewBody",
    controls: [["Draft feedback", "{t(\"requests.preview.feedbackA11y\")}"], ["Regenerate draft", "{t(\"requests.preview.regenerateA11y\")}"], ["Discard draft", "{t(\"requests.preview.discardA11y\")}"], ["File issue", '{p.done ? t("requests.preview.filedA11y") : filing ? t("requests.preview.filingA11y") : t("requests.preview.confirmA11y")}']],
  },
  { view: "Request toast", file: "Requests.tsx", component: "RequestToast", controls: [["Toast", "{a11y}"], ["Dismiss", "{t(\"requests.toast.dismiss\")}"]] },
  { view: "Requests indicator", file: "Requests.tsx", component: "RequestsIndicator", controls: [["Indicator", "{label}", 2], ["Open requests", "{t(\"requests.indicator.a11y\", { words })}"]] },
  { view: "Requests sheet", file: "Requests.tsx", component: "RequestsListOpen", sheets: [["Requests sheet", "{t(\"requests.list.title\")}"]], controls: [["New request", "{t(\"requests.compose.title\")}"]] },
  {
    view: "Request row", file: "Requests.tsx", component: "RequestRowCard",
    controls: [
      ["Open draft preview", "{t(\"requests.row.previewOpenA11y\")}"], ["Discard draft", "{t(\"requests.toast.discardA11y\")}"], ["Preview draft", "{t(\"requests.previewA11y\")}"],
      ["Change", "{t(\"requests.changeA11y\", { number })}"], ["Close", "{t(\"requests.row.closeA11y\", { number })}"], ["Set type", "{t(\"requests.row.setTypeA11y\", { number, type: r.typeDiscrepancy.requested })}"],
      ["Open", "{t(\"requests.openA11y\", { number })}"], ["Open closed", "{t(\"requests.openA11y\", { number: r.number ?? \"\" })}"],
      ["Edit", "{t(\"requests.editA11y\")}"], ["Retry", "{t(\"requests.row.retryA11y\")}"], ["Clear", "{t(\"requests.row.clearA11y\")}"],
    ],
  },
  {
    view: "Requests list", file: "Requests.tsx", component: "RequestsListBody",
    controls: [["Submitted requests", "{t(\"requests.list.submittedA11y\", { count: submitted.length })}"], ["Refresh", "{t(\"requests.list.refresh\")}"], ["Previous page", "{t(\"requests.list.previousA11y\")}"], ["Next page", "{t(\"requests.list.nextA11y\")}"]],
  },
  { view: "Request status card", file: "IssueCardItem.tsx", component: "IssueCardItem", controls: [["Open", "(no label)"]] },
  { view: "Image thumbnails", file: "images.tsx", component: "Thumb", controls: [["Remove image", "{t(\"requests.images.remove\", { number: p.index + 1 })}"]] },

  // ── APM ──────────────────────────────────────────────────────
  { view: "Supervisor outbox", file: "SupervisorOutbox.tsx", component: "SupervisorOutbox", controls: [["Outbox button", "{label}"]], sheets: [["Outbox sheet", '{t("supervisor.outbox.title")}']] },
  { view: "APM row", file: "panel-kit.tsx", component: "Row", controls: [["Row", "{p.label}"]] },
  { view: "Engine banners", file: "EngineBanners.tsx", component: "EngineBanners", controls: [["Copy the fix", '{t("engine.banner.copyFix")}'], ["Create new supervisor", '{t("engine.banner.createSupervisorA11y")}'], ["Bind this chat", '{t("engine.banner.bindChatA11y")}']] },
  {
    view: "Engine control", file: "EnginePanel.tsx", component: "EngineActions",
    controls: [["On/off menu", '{t("engine.control.menuA11y")}'], ["Tick now", '{t("engine.action.retryNowA11y")}'], ["Start supervisor", '{t("engine.action.startSupervisorA11y")}'], ["Set up APM", '{t("engine.action.setUpA11y")}'], ["Open supervisor", '{t("engine.action.openSupervisorA11y")}']],
  },
  { view: "Engine control", file: "EnginePanel.tsx", component: "EngineBody", sheets: [["Set up APM sheet", '{t("engine.setup.title")}']], controls: [["Copy command", '{t("engine.setup.copyCommand")}']] },
  { view: "Engine control", file: "EngineControl.tsx", component: "EngineControlSheet", sheets: [["Engine control sheet", "{t(SHEET_TITLES[step])}"]] },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "MenuStep",
    controls: [["No new work", '{t(PAUSE_STEPS["no-new"].titleKey)}'], ["Drain", "{t(PAUSE_STEPS.drain.titleKey)}"], ["Stop now", "{t(PAUSE_STEPS.stop.titleKey)}"], ["Resume", '{t("common.resume")}']],
  },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "PausePanel",
    controls: [["Pause reason", "{t(cfg.reasonLabelKey)}"], ["Resume automatically", "(no label)"], ["Back to menu", '{t("engine.control.backA11y")}'], ["Confirm pause", "{t(cfg.a11yKey)}"]],
  },
  {
    view: "Engine control", file: "EngineControl.tsx", component: "ResumeStep",
    controls: [["Close", '{t("engine.control.closeA11y")}'], ["Resume engine", '{t("engine.control.resumeA11y")}', 2], ["Resume without restarting", '{t("engine.control.dropAllResumeA11y")}']],
  },
  { view: "Supervisor mode", file: "SupervisorMode.tsx", component: "SupervisorModeSwitch", controls: [["Switch mode", '{t("engine.supervisorMode.a11y", { label })}']] },
  {
    view: "Non-blocking mode", file: "NonBlockingControl.tsx", component: "NonBlockingControl",
    controls: [["Toggle", '{t("engine.nonBlocking.toggleA11y")}'], ["Wait threshold", '{t("engine.nonBlocking.waitA11y")}'], ["Apply wait", '{t("engine.nonBlocking.applyA11y")}']],
  },
  { view: "Task brief", file: "TaskBrief.tsx", component: "TaskBrief", sheets: [["Task brief", "{target?.title ?? t(\"brief.run\")}"]] },
  { view: "Task brief", file: "TaskBrief.tsx", component: "HandOff", controls: [["Hand off", "{t(\"brief.handOff.a11y\", { run: runTitle(r), target: to.target })}"]] },
  {
    view: "Task brief", file: "TaskBrief.tsx", component: "RunButtons",
    controls: [["Retry", "{t(\"common.retryWhat\", { what: runTitle(r) })}"], ["Open agent", "{t(\"brief.openConversationA11y\")}"], ["Confirm cancel", "{t(\"brief.cancel.yesA11y\")}"], ["Keep run", "{t(\"brief.cancel.keepA11y\")}"], ["Cancel", "{t(\"brief.cancel.runA11y\", { run: runTitle(r) })}"]],
  },
  { view: "Runs", file: "RunsMore.tsx", component: "RunsMore", controls: [["Show more", '{t("runs.more.showA11y", { next, count })}']] },
  { view: "Runs", file: "RunSlots.tsx", component: "RoleGroup", controls: [["Change capacity", '{t("runs.role.changeA11y", { role: s.role })}']] },
  { view: "Runs", file: "RunSlots.tsx", component: "Cell", controls: [["Slot", '{t("runs.cell.a11y", { run: runWords(r), state: runPill(r.state, r, t).word })}']] },
  { view: "Runs", file: "RunSlots.tsx", component: "EndedCell", controls: [["Ended run", '{t("runs.ended.a11y", { run: runWords(r), state: runPill(r.state, r, t).word })}']] },
  { view: "Run card", file: "RunSlots.tsx", component: "Card", sheets: [["Run card", "{name}"]], controls: [["Open run", '{t("runs.card.openRunA11y", { name: runName(r) })}'], ["Open conversation", '{t("runs.card.openConversationA11y")}'], ["Card", "{menuLabel}"]] },
  { view: "Runtime", file: "ApmSide.tsx", component: "Runtime", controls: [["Extend", '{t("engine.runtime.extendHourA11y", { what: runtimeWhat(e) })}'], ["Override action", "{`${runtimeAction(e)}: ${runtimeWhat(e)}`}"]] },
  { view: "Agent row", file: "Agents.tsx", component: "AgentRow", controls: [["Agent", "{label}", 2], ["Show all agents", '{t("agents.countShowAll", { count: list.length, ref: refText })}']] },
  { view: "Agent profile", file: "Agents.tsx", component: "AgentProfile", sheets: [["Agent profile sheet", '{t("agents.profile.title")}']], controls: [["Open agent", "{agentLabel(a, p.refText, true)}"]] },
  { view: "Agents sheet", file: "Agents.tsx", component: "AgentsSheet", sheets: [["Agents sheet", "{p.title}"]] },
  { view: "Agents list", file: "Agents.tsx", component: "AgentListRow", controls: [["Agent", "{profileLabel(a, refText, t)}"]] },
  { view: "Agents title row", file: "AgentsTab.tsx", component: "AgentsTab", controls: [["Mode", '{t("agents.mode.a11y")}']] },
  { view: "Agents title row", file: "AgentsLine.tsx", component: "Line", controls: [["Full screen", '{t(p.full ? "agents.line.exitFullScreen" : "agents.line.fullScreen")}']] },
  { view: "Booth", file: "AgentsLine.tsx", component: "Booth", controls: [["Open agent", '{t("agents.booth.repoRobotOpenA11y", { who: agentWho(a, repoRef), state: stateWord(a) })}']] },
  { view: "Booth", file: "AgentsLine.tsx", component: "SupervisorRobot", controls: [["Open supervisor", '{t("agents.booth.openConversationA11y", { label })}'], ["Open supervisor profile", '{t("agents.booth.openProfileA11y", { label })}']] },
  { view: "Station column", file: "AgentsLine.tsx", component: "StationColumn", controls: [["Full station names", '{t(full ? "agents.station.shortenA11y" : "agents.station.expandA11y")}']] },
  { view: "Crate rider", file: "AgentsLine.tsx", component: "CrateRider", controls: [["Open", '{t("agents.crate.openA11y", { label })}']] },
  { view: "Crate rider", file: "AgentsLine.tsx", component: "Rider", controls: [["Open robot", "{label}"]] },
  { view: "Lane head", file: "AgentsLine.tsx", component: "Lane", controls: [["Open task brief", '{[[`#${c.issue}`, c.title].filter(Boolean).join(" "), idleText(c), t("agents.lane.openTaskBrief")].filter(Boolean).join(". ")}']] },
  { view: "Planned area", file: "AgentsLine.tsx", component: "PlannedToggle", controls: [["Planned toggle", '{t(open ? "agents.planned.collapseA11y" : "agents.planned.expandA11y", { count })}']], note: "A lane that finishes Plan fades out and moves to the toggle (area collapsed) or glides to its slot (area open). With reduced motion, it changes place at once." },
  { view: "Ship belt", file: "ShipBelt.tsx", component: "ShipCrate", controls: [["Open shipped crate", '{t("agents.ship.openA11y", { label })}']], note: "When a crate ships and its drop ends, the belt adds a purple crate. At the same time, the shipped lane moves left and fades out, and the lanes to its right close the gap. With reduced motion, each exit is a plain state change." },
  { view: "Agents footer", file: "AgentsLine.tsx", component: "HistoryFooter", controls: [["Issue history issue number", '{t("agents.history.inputA11y")}'], ["Open issue history", '{t("agents.history.openA11y")}']] },
  {
    view: "Already-running dialog", file: "AlreadyRunningDialog.tsx", component: "AlreadyRunningBody", sheets: [["Already-running dialog", "{t(\"tasks.alreadyRunning.title\")}"]],
    controls: [["Cancel", "{t(\"common.cancel\")}"], ["Open run", "{t(\"tasks.alreadyRunning.openRunA11y\", { run: resolvedRun ?? \"\" })}"], ["Open agent", "{t(\"tasks.alreadyRunning.openAgentA11y\", { issue: target.issue })}"]],
  },

  // ── APM settings ─────────────────────────────────────────────
  { view: "APM configuration", file: "ApmSettings.tsx", component: "ApmConfigPage", controls: [["Back", '{focus === "profile" ? "Back to For you" : "Back to the APM view"}'], ["Discard", "Discard the changes"], ["Review and save", "Review and save the changes"]] },
  {
    view: "Discard edits dialog", file: "ApmSettings.tsx", component: "DiscardEditsDialog", sheets: [["Discard edits dialog", "Discard "]],
    controls: [["Keep editing", "Keep editing"], ["Discard", '{action ?? "Discard the changes and leave"}']],
  },
  {
    view: "Profiles", file: "ApmSettings.tsx", component: "Profiles",
    sheets: [["Profile sheet", "Profile"], ["Switch profile sheet", "{switching ? `Switch to ${switching}?` : \"Switch profile\"}"]],
    controls: [
      ["Compare", "Compare the active profile with another"], ["New profile", "New profile"], ["Profile", "Profile: "], ["Profile choice", "{p.name}"],
      ["Create from template", "Create from template "], ["Suggest as template", "Suggest the active profile as a template"], ["Cancel switch", "Cancel"], ["Switch", "Switch to "],
      ["Let dropped providers finish", "Let dropped providers finish current work"],
    ],
  },
  { view: "Profile diff", file: "ApmSettings.tsx", component: "DiffSheet", sheets: [["Profile diff sheet", "Diff "]], controls: [["Compare with", "(no label)"]] },
  {
    view: "New profile sheet", file: "ApmSettings.tsx", component: "NewProfileBody", sheets: [["New profile sheet", "New profile"]],
    controls: [["Name", "Profile name"], ["Empty", "Empty"], ["Template", "{p.kind === \"template\" ? `${p.name.replace(/^repo:/, \"\")} (template)` : p.name}"], ["Cancel", "Cancel"], ["Create", "Create the profile"]],
  },
  { view: "Overrides strip", file: "ApmSettings.tsx", component: "OverridesStrip", controls: [["Remove override", "Remove the override of "]] },
  { view: "Setting menu trigger", file: "ApmSettings.tsx", component: "MenuTrigger", controls: [["Menu", "{label}"]] },
  {
    view: "Capacity quick controls", file: "ApmSettings.tsx", component: "CapacityRow",
    controls: [["Step value", "{`${label} ${row.key}`}"], ["Override for a while", "Override "]],
  },
  { view: "Setting value row", file: "ApmSettings.tsx", component: "ValueRow", controls: [["Value", "{row.key}", 2]] },
  {
    view: "Setting menu", file: "ApmSettings.tsx", component: "RowMenu",
    sheets: [["Setting value sheet", "{r?.key ?? \"Value\"}"]],
    controls: [
      ["Menu", "{r ? `Actions for ${r.key}` : \"Actions\"}"], ["Change in profile", "Change in profile"], ["Override for a while", "Override for a while…"],
      ["Remove override or reset", "{r.source.layer === \"runtime\" ? \"Remove the override\" : \"Reset to base\"}"], ["Explain", "Explain"],
    ],
  },
  { view: "Explain sheet", file: "ApmSettings.tsx", component: "ExplainSheet", sheets: [["Explain sheet", "{k ? `Explain ${k}` : \"Explain\"}"]] },
  { view: "Grants", file: "ApmSettings.tsx", component: "Grants", controls: [["Revoke", "Revoke "]] },
  {
    view: "Save dialog", file: "ApmSettings.tsx", component: "SaveDialog",
    sheets: [["Save dialog", "{done ? `Saved to ${name}` : `Save ${keys.length} change${keys.length === 1 ? \"\" : \"s\"} to ${name}?`}"]],
    controls: [["Close", "Close"], ["Cancel", "Cancel"], ["Save", "Save to "]],
  },
  {
    view: "Override dialog", file: "ApmSettings.tsx", component: "OverrideBody", sheets: [["Override dialog", "Override for a while"]],
    controls: [["New value", "New value"], ["Duration choice", "(no label)"], ["Custom duration", "Custom duration"], ["Reason", "Reason"], ["Cancel", "Cancel"], ["Apply", "{label}"]],
  },

  // ── Sidebar ──────────────────────────────────────────────────
  { view: "Rich sidebar", file: "Sidebar.tsx", component: "RichSidebar", controls: [["Engine and supervisor", "{state}"], ["Retry", "Retry the sidebar summary"], ["Count", "{`${t.label} ${t.value}`}"], ["Today", "{today}"], ["New request", "New request"]] },

  // ── Settings ─────────────────────────────────────────────────
  {
    view: "Settings", file: "SettingsView.tsx", component: "SettingsView",
    controls: [["Open About", "Open About"]],
  },
  { view: "Settings", file: "SettingsView.tsx", component: "BoardSettings", controls: [["Rich sidebar", "Rich sidebar"], ["Notifications", "Notifications"], ["Open the notification events", "Open the notifications of "], ["Discard", "Discard the changes"], ["Save", "Save settings"]] },
  {
    view: "Notifications", file: "NotificationsView.tsx", component: "NotificationsView",
    controls: [["Back", "Back from Notifications"], ["Channel of an event", "Channel of "]],
  },
  { view: "Notifications", file: "NotificationsView.tsx", component: "LogRow", controls: [["Show the card of an entry", "{label}"]] },
  {
    view: "GitHub settings", file: "GitHubFlow.tsx", component: "GitHubGroup", sheets: [["Account sheet", '{t("engine.github.accountSheetTitle")}']],
    controls: [
      ["Choose account", '{t("engine.github.chooseAccountA11y")}'], ["Typed account", '{t("engine.github.account")}'], ["Use the active account", '{t("engine.github.useActiveAccount")}'], ["Account choice", "{a.login}"],
      ["Path to gh (repair step and Advanced)", "{label}"], ["Check again", '{t("engine.github.checkAgainA11y")}'], ["Show or hide Advanced", '{t(showAdvanced ? "engine.github.hideAdvancedA11y" : "engine.github.showAdvancedA11y")}'],
      ["Check path", '{t("engine.github.checkPathA11y")}'],
    ],
  },
  { view: "Live updates row", file: "LiveUpdates.tsx", component: "LiveUpdatesRow", controls: [["Set up, repair or manage", "{`${action} live updates`}"]] },
  {
    view: "Live updates flow", file: "LiveUpdates.tsx", component: "LiveUpdatesFlow",
    controls: [
      ["Back", "Back to Settings"], ["Live updates", "Live updates"], ["Payload URL", "Payload URL"], ["Add the path", "Add the listener path to the Payload URL"], ["Secret", "Secret"],
      ["Generate or replace secret", "{sure ? \"Replace the saved secret with a new one\" : \"Generate a new secret\"}"], ["Keep secret", "Keep the saved secret"], ["Copy secret", "Copy the secret"],
      ["Copy command", "Copy the command that creates or updates the GitHub webhook of "], ["Change port", "Open Advanced to change the port"],
      ["Show or hide Advanced", "{advanced ? \"Hide Advanced\" : \"Show Advanced\"}"], ["Listen address", "Listen address"], ["Port", "Port"], ["Path", "Path"],
      ["Discard", "Discard the Live updates changes"], ["Save", "Save Live updates"],
    ],
  },
  {
    view: "Settings", file: "SettingsView.tsx", component: "LanguageSettings", sheets: [["Language sheet", "{t(\"settings.language.row\")}"]],
    controls: [["Language", "{t(\"settings.language.choose\")}"], ["Language choice", "{l.name}"]],
  },
  {
    view: "Request settings", file: "SettingsView.tsx", component: "RequestSettings", sheets: [["Drafting choice sheet", "{picking === \"model\" ? \"Model\" : \"Drafting agent\"}"]],
    controls: [["Automatic", "Automatic"], ["Drafting agent", "Choose the drafting agent"], ["Drafting model", "Choose the drafting model"], ["Agent choice", "{x.label}"], ["Provider default", "Provider default"], ["Model choice", "{m.label}"]],
  },
  { view: "About", file: "About.tsx", component: "About", controls: [["Back", "Back to Settings"], ["Refresh", "Refresh About"], ["Copy diagnostics", "Copy diagnostics"]] },
  { view: "About line", file: "About.tsx", component: "AboutLine", controls: [["Repair", "{fix.a11y}"]] },
  { view: "Workflows", file: "About.tsx", component: "Workflows", controls: [["Open workflow", "Open "]] },
  { view: "Repository field", file: "SettingsView.tsx", component: "RepoField", controls: [["Repositories", "{value.length ? `Repositories: ${value.join(\", \")}. Change` : \"Choose repositories\"}"]] },
  {
    view: "Repository picker", file: "SettingsView.tsx", component: "RepoPickerOpen", sheets: [["Repository picker sheet", "Choose repositories"]],
    controls: [["Search", "Search repositories"], ["Done", "Done, "], ["Add", "Add "]],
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
