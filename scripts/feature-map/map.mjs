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
  { view: "Board", file: "Screen.tsx", component: "ApmScreen", controls: [["Reset APM settings", '{t("shell.resetSettingsA11y")}']] },
  { view: "Toolbar", file: "Screen.tsx", component: "Toolbar", controls: [["Refresh", '{t("common.refresh")}'], ["Settings", '{t("settings.board.title")}'], ["View tabs", '{t("shell.tabsA11y")}']] },
  { view: "Toolbar", file: "MachinePage.tsx", component: "MachineButton", note: "The count at its corner is the open machine items. Zero stays hidden. The button also shows in the reduced toolbar row above Onboarding.", controls: [["Machine", '{count ? t("shell.machine.buttonCount", { count }) : t("shell.machine.button")}']] },
  { view: "Machine page", file: "MachineHostPanel.tsx", component: "WarningList", note: "The Decisions section lists each machine decision one time (the card of Needs you, from `MachineDecisions`). Each card has **Start discussion**, which opens a session in an empty folder with no repository checkout. An answer settles the card in every repository. A machine decision shows on no repository view and in no repository count.", controls: [["Copy the fix", '{t("shell.machine.host.copyFix")}']] },
  {
    view: "Repository title", file: "RepoTitle.tsx", component: "RepositoryPicker", note: "The title shows the Needs you total for other repositories. The sheet shows each other repository’s count. Zero counts stay hidden.", sheets: [["Repository sheet", '{t("shell.repo.title")}']],
    controls: [["Repository", '{total ? t("shell.repo.changeCountA11y", { repo: p.repo, count: total }) : t("shell.repo.changeA11y", { repo: p.repo })}'], ["Repository choice", '{count ? t("shell.repo.rowCountA11y", { repo: r, count }) : r}']],
  },
  { view: "Onboarding", file: "SettingsView.tsx", component: "Onboarding", controls: [["Connect repository", '{t("settings.board.connectA11y")}']] },

  // ── Tasks ────────────────────────────────────────────────────
  { view: "Tasks", file: "TaskBoard.tsx", component: "EmptyTasks", controls: [["New request", "{t(\"requests.compose.title\")}"]] },
  { view: "Tasks", file: "TaskBoard.tsx", component: "TaskBoard", note: "The Trackers section is the last column. It holds each epic and each standalone split parent, by repository and issue number. It is not a state: nothing drops in it and the Move sheet does not list it.", sheets: [["Move sheet", "{picking ? `#${picking.number}` : t(\"tasks.move.title\")}"]], controls: [["Move target", "{columnTitle(s, t)}"], ["Move sheet action", "{`${t.message({ key: SHEET_ACTION_KEYS[a.kind] }, a.label)} #${picking.number}`}"]] },
  { view: "Block dialog", file: "TaskBoard.tsx", component: "BlockBody", sheets: [["Block dialog", "{t(\"tasks.block.title\", { ref: refOf(target, multi) })}"]], controls: [["Cancel", "{t(\"common.cancel\")}"], ["Block", "{t(\"tasks.block.a11y\", { ref: refOf(target, multi) })}"]] },
  { view: "Multiline field", file: "TaskBoard.tsx", component: "Multiline", controls: [["Text field", "{label}"]] },
  {
    view: "Task card", file: "TaskBoard.tsx", component: "IssueCard",
    controls: [["Move", "{t(\"tasks.card.moveA11y\", { number: issue.number })}"], ["Primary action", "{primaryA11y}"]],
  },
  // The epic's block on a task card: progress and item rows, and the Released or Parked switch (a chip with no write on the read-only preview).
  { view: "Epic line", file: "WaitingChip.tsx", component: "EpicLine", controls: [["Epic switch", '{t("tasks.epic.switch", { n: number })}']] },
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
  { view: "In flight row", file: "InFlight.tsx", component: "Row", controls: [["Open agent, review or GitHub", "{label}"]], note: "An approved PR row has the Approved stamp behind it (not a control; docs/design.md 2.3.2a). An issue row opens the agent or the issue on GitHub. A PR row has one line: the stage chip, then the primary term and the secondary facts as plain meta text, and a `+N` count for the facts that do not fit. The expand control shows only when the details add text." },
  { view: "In flight row", file: "InFlight.tsx", component: "ExpandControl", controls: [["Show or hide details", "{label}"]], note: "A 44 px column at the right edge of a PR row that has facts. It opens the details: one line for each tag group, with the full texts and the clearing condition." },
  { view: "Recently merged", file: "RecentlyMerged.tsx", component: "RecentlyMerged", controls: [["Collapse or expand", '{shown ? t("merged.collapse") : t("merged.expand")}']] },
  { view: "Recently merged pager", file: "RecentlyMerged.tsx", component: "Pager", controls: [["Newer or older merges", "{label}"]] },
  { view: "Recently merged row", file: "RecentlyMerged.tsx", component: "MergedRowView", controls: [["Open merged PR on GitHub", "{label}", 2], ["Follow-up", "{followUpA11y}", 2]] },
  { view: "For you", file: "FollowUps.tsx", component: "FollowUpEntry", controls: [["Follow-up", '{t("followUp.entryA11y", { count })}']] },
  {
    view: "Follow-up", file: "FollowUps.tsx", component: "FollowUps", sheets: [["Report sheet", "{sheetRow.title}"]],
    controls: [["Needs you", '{t("followUp.backA11y")}'], ["Add", '{t("followUp.addA11y")}', 2], ["Pause all", '{t("followUp.pauseAllA11y")}'], ["Resume all", '{t("followUp.resumeAllA11y")}']],
  },
  { view: "Follow-up", file: "FollowUps.tsx", component: "ItemRow", controls: [["Open subject", '{t("followUp.openSubject", { n: f.subject })}'], ["Open report", '{t("followUp.openReport", { title: f.title })}']] },
  { view: "Report", file: "FollowUps.tsx", component: "RemoveRow", controls: [["Remove", '{t("followUp.removeA11y", { title })}'], ["Yes, remove", '{t("followUp.yesRemoveA11y", { title })}'], ["Keep", '{t("followUp.keepA11y", { title })}']] },
  { view: "Report", file: "FollowUps.tsx", component: "RefLink", controls: [["Open issue or PR", "{t(REF_LABEL[target.kind], { n: target.number })}"]] },
  {
    view: "Report", file: "FollowUps.tsx", component: "ReportPane",
    controls: [
      ["Close", '{t("followUp.closeA11y", { title: f.title })}'], ["Latest report", '{t("followUp.latestA11y")}'],
    ],
  },
  { view: "Report", file: "FollowUps.tsx", component: "DetailsGroup", controls: [["Details", '{t(open ? "followUp.hideDetailsA11y" : "followUp.showDetailsA11y")}']] },
  { view: "Report", file: "FollowUps.tsx", component: "ReportButton", controls: [["Report now", '{t("followUp.reportNowA11y", { title: f.title })}'], ["Try now", '{t("followUp.tryNowA11y", { title: f.title })}']] },
  { view: "Report", file: "FollowUps.tsx", component: "HistoryList", controls: [["History", '{t("followUp.historyOpen", { time: whenText(r.at, timeZone, getLanguage()), status: statusText(r.status, t) })}']] },
  {
    view: "Report", file: "FollowUps.tsx", component: "ScheduleRow",
    controls: [["Schedule", '{t("followUp.scheduleSwitchA11y", { title: f.title })}'], ["Edit", '{t("followUp.editA11y", { title: f.title })}'], ["Edit schedule", '{t("followUp.editScheduleA11y", { title: f.title })}']],
  },
  {
    view: "Schedule", file: "FollowUpForms.tsx", component: "ScheduleFields",
    controls: [
      ["Schedule", '{t("followUp.form.schedule")}'], ["Days", "{t(DAY_LABEL[day])}"], ["Daily", '{t("followUp.days.dailyA11y")}'],
      ["Weekdays", '{t("followUp.days.weekdaysA11y")}'], ["Local time", '{t("followUp.form.localTime")}'],
    ],
  },
  {
    view: "Add follow-up", file: "FollowUpForms.tsx", component: "AddFollowUpSheet",
    sheets: [["Add follow-up sheet", '{t("followUp.add.title")}']],
    controls: [
      ["Cancel", '{t("common.cancel")}'], ["Add", '{t("followUp.add.submitA11y")}'], ["Add and try now", '{t("followUp.add.tryNowA11y")}'],
      ["Title", '{t("followUp.form.title")}'], ["Issue or PR", '{t("followUp.form.subject")}'], ["Question", '{t("followUp.form.question")}'],
    ],
  },
  {
    view: "Edit follow-up", file: "FollowUpForms.tsx", component: "EditFollowUpSheet",
    sheets: [["Edit follow-up sheet", '{t("followUp.edit.title")}']],
    controls: [
      ["Cancel", '{t("common.cancel")}'], ["Save", '{t("followUp.edit.saveA11y", { title: row.title })}'],
    ],
  },
  {
    view: "Edit follow-up", file: "FollowUpForms.tsx", component: "EditFieldsForm",
    controls: [
      ["Title", '{t("followUp.form.title")}'], ["Issue or PR", '{t("followUp.form.subject")}'], ["Question", '{t("followUp.form.question")}'],
      ["Hints", '{t("followUp.form.hints")}'], ["End date", '{t("followUp.form.until")}'],
    ],
  },
  {
    view: "Edit follow-up", file: "FollowUpForms.tsx", component: "RewriteBox",
    controls: [
      ["Instruction", '{t("followUp.rewrite.instruction")}'], ["Rewrite", '{t("followUp.rewrite.runA11y")}'],
      ["Accept", '{t("followUp.rewrite.acceptA11y")}'], ["Discard", '{t("followUp.rewrite.discardA11y")}'],
    ],
  },
  {
    view: "Schedule", file: "FollowUpForms.tsx", component: "EditScheduleSheet",
    sheets: [["Edit schedule sheet", '{t("followUp.editSchedule.title")}']],
    controls: [["Cancel", '{t("common.cancel")}'], ["Save", '{t("followUp.editSchedule.saveA11y")}']],
  },
  { view: "PR preview", file: "ReviewBoard.tsx", component: "PrPreviewList", controls: [["Open PR on GitHub", '{t("review.snapshot.open", { n: p.number, title: p.title })}']] },
  { view: "Machine page", file: "ProvidersPanel.tsx", component: "ProfileMenu", controls: [["Profile menu", '{t("engine.providers.profileLinkA11y", { profile: name })}'], ["Profile menu list", '{t("engine.providers.profileMenu")}'], ["Profile choice", '{t("engine.providers.profilePickA11y", { name: n })}'], ["Run settings", '{t("engine.providers.runSettingsA11y", { repo: p.repo ?? "" })}']] },
  { view: "Machine page", file: "QuotaThresholds.tsx", component: "AutoSwitch", controls: [["Auto switch", "{label}"]] },
  { view: "Machine page", file: "ProvidersPanel.tsx", component: "StateIndicator", controls: [["Provider state indicator", "{ind.a11y}"]] },
  { view: "Machine page", file: "QuotaThresholds.tsx", component: "ThresholdButtons", controls: [["Threshold (Session or Week)", '{t(FRONT_A11Y[field], { key: cardKey, value: values[field], source: sourceText(th.source[field], t, zone) })}']] },
  { view: "Machine page", file: "QuotaThresholds.tsx", component: "ThresholdBack", controls: [["Threshold slider (Session or Week)", "{t(SLIDER_A11Y[field])}"], ["Cancel threshold edit", '{t("engine.thresholds.cancel")}'], ["Save thresholds", "{t(doneWord(saving, failed))}"]] },
  { view: "Supervisor today", file: "SupervisorDay.tsx", component: "SupervisorDay", controls: [["Open defect list", '{t("supervisor.day.summary", { figures: supervisorFigures(day).map((f) => `${f.value} ${t(f.labelKey).toLowerCase()}`).join(", ") })}']] },
  { view: "Supervisor defects", file: "SupervisorDay.tsx", component: "DefectsSheet", sheets: [["Defects sheet", '{t("supervisor.day.defectsTitle")}']], controls: [["Open defect issue", '{t("supervisor.day.openIssue", { n: d.issue, title: d.title })}']] },
  { view: "Machine page", file: "QuotaMeters.tsx", component: "QuotaMeters", controls: [["Speed gauge", "{label}"]] },
  {
    view: "Review sheet", file: "ReviewBoard.tsx", component: "ReviewSheet", note: "The footer has one row with two zones. Take over or hand back and Open PR are quiet buttons at the left edge. Revise (secondary) and Approve (accent, the only filled button, always last) are at the right edge. The measured footer width picks the layout, not the window. When the labels do not fit, the two left buttons show icons only. Each keeps its accessible name and a web tooltip. When the icons do not fit, the left buttons move to a line above the right zone. Revise and Approve then share the full width equally. A confirm, a pending action or the Revise box hides the left buttons. After a confirmed Approve the sheet stays open and the Approved stamp (not a control; docs/design.md 2.3.2a) replaces Revise and Approve.", sheets: [["Review sheet", "{`${pr.title} ${refOf(pr, multi)}`}"]],
    controls: [
      ["Take over or hand back", '{pr.manual ? t("review.manual.handBackA11y", { n: pr.number }) : t("review.manual.takeOverA11y", { n: pr.number })}'],
      ["Cancel approval", '{t(design ? "review.sheet.cancelAccepting" : "review.sheet.cancelApproval")}'],
      ["Open PR", '{t("review.sheet.openGithubA11y", { n: pr.number })}'],
      ["Approve", '{confirming ? confirm.confirmA11y : t(design ? "review.sheet.acceptA11y" : "review.sheet.approveA11y", { n: pr.number })}'],
      ["Revise", '{t("review.sheet.reviseA11y", { n: pr.number })}'],
      ["Send", '{t("review.sheet.sendA11y", { n: pr.number })}'],
      ["Cancel revise", '{t("review.sheet.cancelRevise")}'],    ],
  },
  { view: "Review sheet", file: "ReviewBoard.tsx", component: "Summary", note: "The facts box names the checks result and the verifier verdict one time. The summary below it lists the checks only when a check failed or runs: failing checks first, then running ones, then passing ones. When every check passed, a quiet Details button opens and closes the list. The Latest verdict section shows only when the verifier comment adds findings (a failing or needs-user report, a passing report with Blocking or Nits items, or a custom comment), or as a translated word when the facts box has no Verifier chip.", controls: [["Check details", '{t(checksOpen ? "review.sheet.hideCheckDetailsA11y" : "review.sheet.showCheckDetailsA11y")}']] },
  { view: "Review sheet images", file: "PrImages.tsx", component: "Thumb", note: "The Images section of the review sheet shows the images of the full PR body, in body order, below the description and outside its 240-pixel clip. The images keep the groups of the body: a table shows as rows of cells under their column labels, and the other images as thumbnails under their heading. A thumbnail loads only while it is on screen. A thumbnail opens the image viewer. A failed image shows an error with Retry for that image only.", controls: [["Image thumbnail", "{name}"]] },
  { view: "Review sheet images", file: "PrImages.tsx", component: "LinkImage", controls: [["Image link", '{t("review.images.linkA11y", { name })}']] },
  { view: "Image viewer", file: "ImageViewer.tsx", component: "Glass", note: "The viewer opens over the review sheet on a thumbnail and starts at Fit. The buttons are Close, Previous, Next, Zoom out, Fit, 100% and Zoom in. Previous, Next and the arrow keys move between images in the order on screen. The top bar names the column and the row of a table image, and the group. Escape closes the viewer only. On a phone the picture fills the screen, a pinch zooms and a drag pans. Both button bars sit inside the safe area, and each button is at least 44 by 44 px and responds to a tap. Close returns focus to the thumbnail and keeps the sheet's scroll position.", controls: [["Viewer button", "{p.label}"]] },
  { view: "More link", file: "ReviewBoard.tsx", component: "Summary", controls: [["More", "(no label)", 2], ["Read full description", '{t("review.sheet.readFull")}']] },
  { view: "Check row", file: "SettingsView.tsx", component: "CheckRow", controls: [["Check", "{label}"]] },
  { view: "Title link", file: "Board.tsx", component: "TitleLink", controls: [["Open", "{label}"]] },

  // ── Board columns ────────────────────────────────────────────
  // The one error-with-Retry of every view that waits on a subscription (docs/board.md, Loading): Needs you, Providers,
  // Engine, Runtime, Runs, Tasks, the Agents line and Requests show it in place of their skeleton.
  { view: "Feed loading", file: "FeedGate.tsx", component: "FeedRetry", controls: [["Retry", "{t(\"common.retryWhat\", { what })}"]] },
  { view: "Columns", file: "Board.tsx", component: "Board", controls: [["Column", "{col.name && col.name !== col.title ? col.name : undefined}"], ["Open repository", '{t("board.openOnGithub", { repo })}']] },
  { view: "Column tabs", file: "Board.tsx", component: "Pills", controls: [["Column tab", "(no label)"]] },

  // ── Needs you ────────────────────────────────────────────────
  // One group for each card kind (client/NeedsYou.tsx); a name stays unique inside the view.
  {
    view: "Missing permissions", file: "FollowUpMissingCard.tsx", component: "MissingRequest",
    controls: [
      ["Pattern checkbox", "{label}"],
      ["Ignore", '{t("needsYou.missing.ignoreItem", { label })}'],
      ["Allow", '{t("needsYou.missing.allow")}'],
      ["Change question", '{t("needsYou.missing.edit")}'],
    ],
  },
  { view: "Needs you", file: "NeedsYou.tsx", component: "FilterRow", controls: [["Filter chip", "{`${t(chip.labelKey)}, ${chip.count}`}"]] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "PrCard", controls: [["Review PR", '{t("needsYou.reviewPr", { n: it.pr })}'], ["Open review of an approved PR", '{t("needsYou.openReviewOf", { n: it.pr })}']] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "MergeHoldCard", controls: [["Open review", '{t("needsYou.openReviewOf", { n: e.pr })}']] },
  { view: "Needs you", file: "NeedsYou.tsx", component: "FollowUpCard", controls: [["Report", '{t("needsYou.followUp.reportA11y", { title: it.followUp.title })}']] },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "PermissionCard",
    controls: [
      ["Deny", '{t("needsYou.permission.denyA11y", { subject: q.subject ?? "" })}'], ["Allow once", '{t("needsYou.permission.allowOnceA11y", { subject: q.subject ?? "" })}'],
      ["Always allow", '{always ? t("needsYou.permission.alwaysConfirmA11y", { pattern: q.pattern ?? "", role: q.role }) : t("needsYou.permission.alwaysA11y", { pattern: q.pattern ?? "" })}'],
      ["Cancel", '{t("common.cancel")}'],
    ],
  },
  {
    view: "Needs you", file: "CardDiscussButton.tsx", component: "CardDiscussButton",
    note: "One button with one robot icon on every card kind (permission, question, intake, follow-up missing, decision, merge hold, PR, follow-up report), rightmost in the one action row or in the right slot after the card's own action. It shows only when the board can open an agent.",
    controls: [["Start discussion", '{t("needsYou.discuss.startFor", { subject })}']],
  },
  {
    view: "Needs you", file: "ChoiceBubbles.tsx", component: "ChoiceBubbles",
    note: "One pressable bubble per option on decision cards and question cards.",
    controls: [["Choice bubble", "{label}"]],
  },
  { view: "Needs you", file: "NeedsYou.tsx", component: "EditEntryButton", controls: [["Edit entry", '{t("needsYou.permission.editEntryA11y", { pattern: q.pattern })}']] },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "EntryEditorBody",
    controls: [["Entry pattern", '{t("settings.perm.pattern")}'], ["Save entry", '{t("needsYou.permission.entrySave")}'], ["Cancel entry", '{t("common.cancel")}']],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "DecisionCard",
    controls: [
      ["Workflow answer", "{answerA11y(o, recommendedWorkflow?.id === o.id)}"],
      ["Details", '{t(detailsOpen ? "needsYou.decision.hideDetailsFor" : "needsYou.decision.showDetailsFor", { id: d.id })}'], ["Copy run ID", '{t("needsYou.decision.copyRunA11y", { run: runId })}'],
      ["Open chat", '{t("needsYou.openChatFor", { name: d.id })}'],
      ["Confirm", '{t("needsYou.decision.confirmA11y", { id: d.id, label: optionLabel(o) })}'], ["Cancel confirm", "{cancelConfirmA11y(o)}"],
      ["Add note", '{t("needsYou.decision.addNoteA11y", { id: d.id })}'], ["Reply other", '{answerA11y(replyOption, recommendedWorkflow === replyOption, t("needsYou.decision.replyOther"))}'], ["Note", "{noteLabel}"], ["Send note", '{t("needsYou.decision.sendFor", { label: notingLabel, id: d.id })}'], ["Cancel note", '{t("needsYou.decision.cancelNote", { id: d.id })}'],
      ["Rule-gap pattern", '{t("needsYou.decision.patternFor", { id: d.id })}'],
    ],
  },
  {
    view: "Needs you", file: "NeedsYou.tsx", component: "QuestionCard",
    controls: [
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
  { view: "APM row", file: "panel-kit.tsx", component: "Row", note: "**APM › Supervisor says** uses this row for `Now`, `Stuck` and `Needs you`, with the label first. Parts with no content fold into one **Nothing** row.", controls: [["Row", "{p.label}"]] },
  { view: "Engine banners", file: "EngineBanners.tsx", component: "EngineBanners", controls: [["Copy the fix", '{t("engine.banner.copyFix")}'], ["Create new supervisor", '{t("engine.banner.createSupervisorA11y")}'], ["Bind this chat", '{t("engine.banner.bindChatA11y")}']] },
  { view: "Engine control", file: "EngineChips.tsx", component: "EngineChips", controls: [["Attention chip", '{t(ACTION_A11Y[action], { label: x.label })}']] },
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
  { view: "Task brief", file: "TaskBrief.tsx", component: "QueuedHandOff", controls: [["Hand off queued", "{t(\"brief.handOff.a11y\", { run: `#${issue}`, target: to.target })}"]] },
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
  { view: "Runtime", file: "ApmSide.tsx", component: "Runtime", controls: [["Extend", '{t("engine.runtime.extendHourA11y", { what: runtimeWhat(e, t) })}'], ["Override action", "{`${runtimeAction(e, t)}: ${runtimeWhat(e, t)}`}"]] },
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
  { view: "APM configuration", file: "ApmSettings.tsx", component: "ApmConfigPage", note: "The Run settings section of Settings. Each row shows a plain label with the config key below it as a muted monospace line. The source badge does not show for a value from the kit default.", controls: [["Discard", '{t("settings.apm.discardA11y")}'], ["Review and save", '{t("settings.apm.reviewA11y")}']] },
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
      ["Menu", '{r ? t("settings.apm.actionsFor", { key: r.key }) : t("settings.apm.actions")}'], ["Override for a while", '{t("settings.apm.overrideWhile")}'],
      ["Remove override or reset", '{r.source.layer === "runtime" ? t("settings.apm.removeOverride") : t("settings.apm.resetToBase")}'], ["Explain", '{t("settings.apm.explain")}'],
    ],
  },
  {
    view: "Setting change item", file: "ApmSettings.tsx", component: "ChangeRow", note: "The first item of the Setting menu. It names the file that the change saves to: the profile, or settings.yml for a key of the new layout that has its home there.",
    controls: [["Change in settings.yml", '{t("settings.apm.changeInSettings")}'], ["Change in profile", '{view.profile ? t("settings.apm.changeInProfileNamed", { name: view.profile }) : t("settings.apm.changeInProfile")}']],
  },
  { view: "Explain sheet", file: "ApmSettings.tsx", component: "ExplainSheet", sheets: [["Explain sheet", '{k ? t("settings.apm.explainKey", { key: k }) : t("settings.apm.explain")}']] },
  { view: "Grants", file: "ApmSettings.tsx", component: "Grants", controls: [["Revoke", '{t("settings.apm.revokeA11y", { role: g.role, pattern: g.pattern })}']] },
  {
    view: "Permission settings", file: "PermissionSettings.tsx", component: "PermissionSettings", note: "One role at a time: the Allow, Ask and Deny lists in broker order. Each owner group keeps broker order. Kit starts collapsed.",
    controls: [["Add entry", '{t("settings.perm.add")}'], ["Show or hide Kit rules", '{showBuiltIn ? t("settings.perm.hideBuiltIn") : t("settings.perm.showBuiltIn", { n: hidden })}']],
  },
  { view: "Permission chip", file: "PermissionSettings.tsx", component: "Chip", note: "A role, decision, scope or expiry choice.", controls: [["Choice", "{label}"]] },
  {
    view: "Permission rule", file: "PermissionSettings.tsx", component: "RuleLine",
    controls: [["Rule details", "{row.pattern}"]],
  },
  {
    view: "Permission rule", file: "PermissionSettings.tsx", component: "EntryActions", note: "Only the rules of This machine have Edit and Remove. Kit and shared rules have none.",
    controls: [["Edit", '{t("settings.perm.editA11y", { decision: decisionText, role: who, pattern })}'], ["Remove", '{t("settings.perm.removeA11y", { decision: decisionText, role: who, pattern })}']],
  },
  {
    view: "Permission entry sheet", file: "PermissionSettings.tsx", component: "EntrySheet", sheets: [["Permission entry sheet", '{t(editing ? "settings.perm.editTitle" : "settings.perm.addTitle")}']],
    controls: [
      ["Cancel", '{t("common.cancel")}'], ["Save", '{t(editing ? "settings.perm.saveChanges" : "settings.perm.save")}'], ["Pattern", '{t("settings.perm.pattern")}'], ["Reason", '{t("settings.perm.reason")}'],
    ],
  },
  {
    view: "Save dialog", file: "ApmSettings.tsx", component: "SaveDialog",
    sheets: [["Save dialog", '{done ? t("settings.apm.savedTo", { name: done.name }) : t("settings.apm.saveTitle", { count: keys.length, name })}']],
    controls: [["Close", '{t("common.close")}'], ["Cancel", '{t("common.cancel")}'], ["Save", '{t("settings.apm.saveTo", { name })}']],
  },
  {
    view: "Override dialog", file: "ApmSettings.tsx", component: "OverrideBody", sheets: [["Override dialog", '{t("settings.apm.overrideTitle")}']],
    controls: [["New value", '{t("settings.apm.newValue")}'], ["Duration choice", "(no label)"], ["Custom duration", '{t("settings.apm.customDuration")}'], ["Reason", '{t("settings.apm.reason")}'], ["Cancel", '{t("common.cancel")}'], ["Apply", "{label}"]],
  },

  // ── Sidebar ──────────────────────────────────────────────────
  { view: "Rich sidebar", file: "Sidebar.tsx", component: "RichSidebar", controls: [["Engine and supervisor", "{state}"], ["Retry", '{t("sidebar.retryA11y")}'], ["Needs you, In flight and Running", "{`${tile.label} ${tile.value}`}"], ["Today", "{today}"], ["New request", '{t("sidebar.newRequest")}']] },

  // ── Settings ─────────────────────────────────────────────────
  {
    view: "Settings", file: "SettingsView.tsx", component: "SettingsView",
    note: "Three groups (This machine, Repository, Kit) under the repository selector. This machine has four sections: Board preferences, Run settings, Permissions and Sources. Repository and Kit group read-only rows by purpose with a group info tip on each heading and one tab-level file and change-path header. Back shows after a shortcut opened Settings, and after Repository values opened the Repository group from About (it returns to About).",
    controls: [["Open About", '{t("settings.board.aboutA11y")}'], ["Groups", '{t("settings.level.a11y")}'], ["Machine sections", '{t("settings.section.a11y")}']],
  },
  { view: "Settings", file: "SettingsLevels.tsx", component: "GroupTip", controls: [["Group info tip", "(no label)"]] },
  { view: "Settings", file: "SettingsView.tsx", component: "BackButton", controls: [["Back", '{toAbout ? t("settings.backAboutA11y") : t("settings.backA11y")}']] },
  {
    view: "Settings", file: "SettingsView.tsx", component: "RepoSwitch", sheets: [["Settings repository sheet", '{t("settings.board.chooseRepos")}']],
    controls: [["Repository", '{t("settings.repo.a11y", { repo })}'], ["Repository choice", "{name}"]],
  },
  {
    view: "Settings", file: "SettingsView.tsx", component: "BoardSettings",
    controls: [
      ["Rich sidebar", '{t("settings.board.richSidebar")}'], ["Notifications", '{t("settings.board.notifications")}'], ["Open the notification events", '{t("settings.board.openNotifications", { repo })}'],
      ["Web board", '{t("settings.web.enable")}'], ["Web board listen address", '{t("settings.web.listenAddress")}'], ["Web board port", '{t("settings.web.port")}'], ["Allow public address", '{t("settings.web.allowPublic")}'], ["Copy web board URL", '{t("settings.web.copyUrlA11y")}'],
      ["Discard", '{t("settings.board.discardA11y")}'], ["Save", '{t("settings.board.saveA11y")}'],
    ],
  },
  {
    view: "Notifications", file: "NotificationsView.tsx", component: "NotificationsView",
    controls: [["Back", '{t("settings.notifications.backA11y")}'], ["Channel of an event", '{t("settings.notifications.channelOf", { id: label })}']],
  },
  { view: "Notifications", file: "NotificationsView.tsx", component: "LogRow", controls: [["Show the card of an entry", "{label}"], ["Show Machine from an entry", "{t(\"settings.notifications.showMachine\")}"]] },
  {
    view: "GitHub settings", file: "GitHubFlow.tsx", component: "GitHubGroup", sheets: [["Account sheet", '{t("engine.github.accountSheetTitle")}']],
    controls: [
      ["Choose account", '{t("engine.github.chooseAccountA11y")}'], ["Typed account", '{t("engine.github.account")}'], ["Use the active account", '{t("engine.github.useActiveAccount")}'], ["Account choice", "{a.login}"],
      ["Path to gh (repair step and Advanced)", "{label}"], ["Check again", '{t("engine.github.checkAgainA11y")}'], ["Show or hide Advanced", '{t(showAdvanced ? "engine.github.hideAdvancedA11y" : "engine.github.showAdvancedA11y")}'],
      ["Check path", '{t("engine.github.checkPathA11y")}'],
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
    view: "Settings", file: "SettingsView.tsx", component: "TimeZoneSettings",
    controls: [["Report time zone", "{t(\"settings.timeZone.row\")}"], ["Time zone reset", "{t(\"settings.timeZone.resetA11y\", { zone: host })}"]],
  },
  {
    view: "Request settings", file: "SettingsView.tsx", component: "RequestSettings", sheets: [["Drafting choice sheet", '{picking === "model" ? t("settings.board.model") : t("settings.board.draftingAgent")}']],
    controls: [["Automatic", '{t("settings.board.automatic")}'], ["Drafting agent", '{t("settings.board.chooseAgentA11y")}'], ["Drafting model", '{t("settings.board.chooseModelA11y")}'], ["Agent choice", "{x.label}"], ["Provider default", '{t("settings.board.providerDefault")}'], ["Model choice", "{m.label}"]],
  },
  { view: "About", file: "About.tsx", component: "About", controls: [["Back", '{t("settings.about.backA11y")}'], ["Refresh", '{t("settings.about.refreshA11y")}'], ["Copy diagnostics", '{t("settings.about.copy")}'], ["Open repository values", '{t("settings.about.repoValuesOpenA11y", { repo })}']] },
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
      ["Choose checkout", '{t("stats.chooseCheckout")}'], ["Window", '{t("stats.windowA11y")}'], ["Window toggle", "{t(`stats.window.show.${next}`)}"],
    ],
  },
  // The info tip of each hero tile and section heading, By role · model included (docs/design.md 13.8), the issue link of By issue, and Show more in By issue.
  { view: "Stats", file: "StatsSections.tsx", component: "StatsTip", controls: [["Definition", "(no label)"]] },
  { view: "Stats", file: "StatsSections.tsx", component: "IssueRows", controls: [["Open issue", "{r.title}"]] },
  { view: "Stats", file: "StatsSections.tsx", component: "CostBreakdown", controls: [["Show more issues", '{t("stats.byIssue.moreA11y")}']] },
  // The Eva group (13.3 items 2 to 6): Retry stays inside the group, and the Failure ranking has issue links.
  { view: "Stats", file: "StatsEva.tsx", component: "EvaRetry", controls: [["Retry Eva figures", '{t("stats.eva.retryA11y")}']] },
  { view: "Stats", file: "StatsEva.tsx", component: "FailureRowView", controls: [["Open failing issue", "{l.title}"]] },
  { view: "Stats", file: "Stats.tsx", component: "NoDelivery", controls: [["Show 30 days", '{t("stats.window.show.30d")}']] },
  // ── Docs ─────────────────────────────────────────────────────
  { view: "Docs", file: "Docs.tsx", component: "DocsView", controls: [["Back to files", '{t("docs.backToList")}']] },
  { view: "Docs file list", file: "Docs.tsx", component: "FileList", controls: [["Open file", '{t("docs.openFile", { path: f.path })}']] },
  {
    view: "Stats checkout", file: "Stats.tsx", component: "CheckoutRow",
    controls: [["Change", '{t("stats.checkout.changeA11y")}'], ["Checkout path", '{t("stats.checkout.pathLabel", { repo })}'], ["Save", '{t("stats.checkout.saveA11y")}'], ["Use found", '{t("stats.checkout.useFoundA11y")}'], ["Cancel", '{t("common.cancel")}']],
  },
];

// Names for controls that a design proposes and the client does not have yet (workflow/spec/design-review.md). They stay
// out of FEATURES. When the client adds a control, move its name to GROUPS and remove it here: the test fails while a
// name is in both.
export const PROPOSED = [
  { title: "Stats", design: 2600, implement: 2601, prototype: "design/stats.html", names: ["Stats › Retry supervisor day"] },];

// The flat entries the test and the renderer use: { name, kind, view, file, component, match, count }.
export const FEATURES = GROUPS.flatMap((g) => [
  ...(g.sheets ?? []).map(([name, match, count = 1]) => ({ name, kind: "view", view: g.view, file: g.file, component: g.component, match, count })),
  ...(g.controls ?? []).map(([name, match, count = 1]) => ({ name: `${g.view} › ${name}`, kind: "control", view: g.view, file: g.file, component: g.component, match, count })),
]);
