// English group titles, info tips, and source badges for read-only Settings views (Repository and Kit).
// The plain key labels (`settings.keyLabel.*`) live in client/i18n/settings-messages.ts (client/setting-labels.ts).
// All keys live under `settings.`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const settingsKeysMessages = {
  // Tab-level headers for Repository and Kit tabs.
  "settings.level.repoSummary": "Read-only · Change by PR",
  "settings.level.kitSummary": "Built-in kit defaults · Read-only",

  // Single-language source badges for Repository and Kit rows.
  "settings.source.repo": "Repository",
  "settings.source.kit": "Kit default",
  "settings.source.profile": "Profile",
  "settings.source.runtime": "Override",
  "settings.source.settings": "Settings",
  "settings.source.host": "Host",
  "settings.source.localRules": "Local rules",

  // Formatted boolean values for read-only rows.
  "settings.value.on": "On",
  "settings.value.off": "Off",

  // Group InfoTip terms and change-location text.
  "settings.tip.controls": "Controls",
  "settings.tip.where": "Where to change",
  "settings.tip.whereRepo": "Change by PR in {file}.",
  "settings.tip.whereKit": "Built-in kit defaults. Each row names whether it can be changed in settings.yml, in a profile, or has no change path.",

  // Purpose group titles.
  "settings.group.people": "People",
  "settings.group.review": "Review",
  "settings.group.docs": "Docs",
  "settings.group.contracts": "Contracts",
  "settings.group.verification": "Verification",
  "settings.group.testContainer": "Test container",
  "settings.group.assets": "Assets",
  "settings.group.board": "Board and issues",
  "settings.group.permissions": "Permissions",
  "settings.group.dispatch": "Dispatch and capacity",
  "settings.group.quota": "Quota",
  "settings.group.engine": "Engine",
  "settings.group.supervisor": "Supervisor and schedule",
  "settings.group.notifications": "Notifications",
  "settings.group.general": "General",
  "settings.group.other": "Other",

  // Purpose group InfoTip descriptions ("Controls").
  "settings.groupTip.people": "Maintainers whose approvals and comments count as workflow signals.",
  "settings.groupTip.review": "Code review, self-review, preflight checks, and PR approval commands.",
  "settings.groupTip.docs": "Document paths, writing and design skills, submission language, and repository guidance.",
  "settings.groupTip.contracts": "Protected paths and contract tests that require human review before Autopilot merges.",
  "settings.groupTip.verification": "Local checks, test commands, required PR artifacts, and verifier limits.",
  "settings.groupTip.testContainer": "Container image, Dockerfile, setup command, and copied outputs for isolated test runs.",
  "settings.groupTip.assets": "PR asset branch, branch naming, and worktree layout for Agent runs.",
  "settings.groupTip.board": "Issue labels, types, intake routing, dependency patterns, and board behavior.",
  "settings.groupTip.permissions": "Shared permission rules, trusted domains, readable paths, and approval timeouts.",
  "settings.groupTip.dispatch": "Provider selection, role capacity, backlog limits, load balancing, and MCP servers.",
  "settings.groupTip.quota": "Provider quota thresholds for pausing and starting work.",
  "settings.groupTip.engine": "Engine tick intervals, retry limits, host load guards, and state retention.",
  "settings.groupTip.supervisor": "Supervisor rotation, event redelivery, and scheduled follow-up jobs.",
  "settings.groupTip.notifications": "Notification commands, merge windows, quiet hours, and rate limits.",
  "settings.groupTip.general": "Identity mode, GitHub App slug, and report language or time zone.",
  "settings.groupTip.other": "Additional configuration keys that do not belong to a named group.",
} satisfies Record<string, Message>;
