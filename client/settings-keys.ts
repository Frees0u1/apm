// Pure helpers for read-only Settings views (Repository and Kit) and shared key labels reusable by the Local tab:
// purpose-based grouping with an Other fallback, group InfoTip content, plain localized key labels,
// single-language source badges, and non-JSON value formatting with secret redaction.
import type { ConfigKeyRow } from "../shared/panel.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";
import type { GenericInfoTipContent } from "./info-tip.ts";

export type SettingsGroupId =
  | "people"
  | "review"
  | "docs"
  | "contracts"
  | "verification"
  | "testContainer"
  | "assets"
  | "board"
  | "permissions"
  | "dispatch"
  | "quota"
  | "engine"
  | "supervisor"
  | "notifications"
  | "general"
  | "other";

const SETTINGS_GROUP_ORDER: readonly SettingsGroupId[] = [
  "people",
  "review",
  "docs",
  "contracts",
  "verification",
  "testContainer",
  "assets",
  "board",
  "permissions",
  "dispatch",
  "quota",
  "engine",
  "supervisor",
  "notifications",
  "general",
  "other",
];

const GROUP_TITLE_KEYS: Record<SettingsGroupId, MessageKey> = {
  people: "settings.group.people",
  review: "settings.group.review",
  docs: "settings.group.docs",
  contracts: "settings.group.contracts",
  verification: "settings.group.verification",
  testContainer: "settings.group.testContainer",
  assets: "settings.group.assets",
  board: "settings.group.board",
  permissions: "settings.group.permissions",
  dispatch: "settings.group.dispatch",
  quota: "settings.group.quota",
  engine: "settings.group.engine",
  supervisor: "settings.group.supervisor",
  notifications: "settings.group.notifications",
  general: "settings.group.general",
  other: "settings.group.other",
};

const GROUP_TIP_KEYS: Record<SettingsGroupId, MessageKey> = {
  people: "settings.groupTip.people",
  review: "settings.groupTip.review",
  docs: "settings.groupTip.docs",
  contracts: "settings.groupTip.contracts",
  verification: "settings.groupTip.verification",
  testContainer: "settings.groupTip.testContainer",
  assets: "settings.groupTip.assets",
  board: "settings.groupTip.board",
  permissions: "settings.groupTip.permissions",
  dispatch: "settings.groupTip.dispatch",
  quota: "settings.groupTip.quota",
  engine: "settings.groupTip.engine",
  supervisor: "settings.groupTip.supervisor",
  notifications: "settings.groupTip.notifications",
  general: "settings.groupTip.general",
  other: "settings.groupTip.other",
};

const EXACT_GROUPS: Record<string, SettingsGroupId> = {
  maintainers: "people",
  approveCommand: "review",
  handoverPreflight: "review",
  skillPreflight: "review",
  handoverRulesExperiment: "review",
  promptLayoutExperiment: "review",
  docPaths: "docs",
  guidance: "docs",
  verification: "verification",
  verifierMemory: "verification",
  assetBranch: "assets",
  branchPrefix: "assets",
  worktreeDir: "assets",
  worktreeSeeds: "assets",
  labels: "board",
  issueTypes: "board",
  dependsPattern: "board",
  nativeStatus: "board",
  agentPrefix: "board",
  "dispatch.permissionMode": "permissions",
  notify: "notifications",
  identity: "general",
  appSlug: "general",
};

const PREFIX_GROUPS: readonly (readonly [prefix: string, group: SettingsGroupId])[] = [
  ["selfReview.", "review"],
  ["review.", "review"],
  ["docSkills.", "docs"],
  ["designSkills.", "docs"],
  ["submit.", "docs"],
  ["coreContracts.", "contracts"],
  ["checks.", "verification"],
  ["commands.", "verification"],
  ["verifier.", "verification"],
  ["testContainer.", "testContainer"],
  ["board.", "board"],
  ["intake.", "board"],
  ["permissions.", "permissions"],
  ["dispatch.", "dispatch"],
  ["balancer.", "dispatch"],
  ["providers.", "dispatch"],
  ["mcp.", "dispatch"],
  ["quota.", "quota"],
  ["engine.", "engine"],
  ["state.", "engine"],
  ["stats.", "engine"],
  ["supervisor.", "supervisor"],
  ["schedule.", "supervisor"],
  ["followUps.", "supervisor"],
  ["notifications.", "notifications"],
  ["report.", "general"],
];

export function groupOfKey(key: string): SettingsGroupId {
  const exact = EXACT_GROUPS[key];
  if (exact) return exact;
  for (const [prefix, group] of PREFIX_GROUPS) {
    if (key.startsWith(prefix) || key === prefix.slice(0, -1)) return group;
  }
  return "other";
}

export function groupTitleKey(group: SettingsGroupId): MessageKey {
  return GROUP_TITLE_KEYS[group];
}

export function groupLevelRows(rows: readonly ConfigKeyRow[]): { id: SettingsGroupId; rows: ConfigKeyRow[] }[] {
  const buckets = new Map<SettingsGroupId, ConfigKeyRow[]>();
  for (const row of rows) {
    const id = groupOfKey(row.key);
    const list = buckets.get(id);
    if (list) list.push(row);
    else buckets.set(id, [row]);
  }
  return SETTINGS_GROUP_ORDER
    .filter((id) => buckets.has(id))
    .map((id) => ({ id, rows: buckets.get(id)! }));
}

const DEFAULT_REPO_FILE = ".github/apm/config.yml";

export function repoConfigFile(repoFile?: string): string {
  return repoFile ?? DEFAULT_REPO_FILE;
}

export function groupTipContent(
  group: SettingsGroupId,
  level: "repo" | "kit",
  repoFile: string | undefined,
  t: Translate,
): GenericInfoTipContent {
  const title = t(GROUP_TITLE_KEYS[group]);
  const controls = t(GROUP_TIP_KEYS[group]);
  const where = level === "repo"
    ? t("settings.tip.whereRepo", { file: repoConfigFile(repoFile) })
    : t("settings.tip.whereKit");
  return {
    title,
    rows: [
      [t("settings.tip.controls"), controls],
      [t("settings.tip.where"), where],
    ],
  };
}

const STATIC_KEY_LABELS: Record<string, MessageKey> = {
  maintainers: "settings.keyLabel.maintainers",
  identity: "settings.keyLabel.identity",
  appSlug: "settings.keyLabel.appSlug",
  agentPrefix: "settings.keyLabel.agentPrefix",
  guidance: "settings.keyLabel.guidance",
  handoverPreflight: "settings.keyLabel.handoverPreflight",
  skillPreflight: "settings.keyLabel.skillPreflight",
  promptLayoutExperiment: "settings.keyLabel.promptLayoutExperiment",
  handoverRulesExperiment: "settings.keyLabel.handoverRulesExperiment",
  "testContainer.image": "settings.keyLabel.testContainer.image",
  "testContainer.dockerfile": "settings.keyLabel.testContainer.dockerfile",
  "testContainer.setup": "settings.keyLabel.testContainer.setup",
  "testContainer.outputs": "settings.keyLabel.testContainer.outputs",
  assetBranch: "settings.keyLabel.assetBranch",
  branchPrefix: "settings.keyLabel.branchPrefix",
  worktreeDir: "settings.keyLabel.worktreeDir",
  worktreeSeeds: "settings.keyLabel.worktreeSeeds",
  dependsPattern: "settings.keyLabel.dependsPattern",
  issueTypes: "settings.keyLabel.issueTypes",
  "intake.state": "settings.keyLabel.intake.state",
  "intake.guidance": "settings.keyLabel.intake.guidance",
  "intake.duplicateTitle": "settings.keyLabel.intake.duplicateTitle",
  "submit.language": "settings.keyLabel.submit.language",
  nativeStatus: "settings.keyLabel.nativeStatus",
  "commands.test": "settings.keyLabel.commands.test",
  "commands.setup": "settings.keyLabel.commands.setup",
  "commands.deploy": "settings.keyLabel.commands.deploy",
  verification: "settings.keyLabel.verification",
  "designSkills.primary": "settings.keyLabel.designSkills.primary",
  "designSkills.secondary": "settings.keyLabel.designSkills.secondary",
  docPaths: "settings.keyLabel.docPaths",
  "selfReview.enabled": "settings.keyLabel.selfReview.enabled",
  "selfReview.skill": "settings.keyLabel.selfReview.skill",
  "followUps.schedule": "settings.keyLabel.followUps.schedule",
  "schedule.jobs": "settings.keyLabel.schedule.jobs",
  "schedule.intervalMinutes": "settings.keyLabel.schedule.intervalMinutes",
  "schedule.reloadStalledPlugin": "settings.keyLabel.schedule.reloadStalledPlugin",
  "review.providers": "settings.keyLabel.review.providers",
  "review.maxReviewers": "settings.keyLabel.review.maxReviewers",
  "review.domains": "settings.keyLabel.review.domains",
  "review.criticalPaths": "settings.keyLabel.review.criticalPaths",
  "coreContracts.paths": "settings.keyLabel.coreContracts.paths",
  "coreContracts.tests": "settings.keyLabel.coreContracts.tests",
  approveCommand: "settings.keyLabel.approveCommand",
  "report.language": "settings.keyLabel.report.language",
  "report.timeZone": "settings.keyLabel.report.timeZone",
  verifierMemory: "settings.keyLabel.verifierMemory",
  "board.unblockTo": "settings.keyLabel.board.unblockTo",
  "board.verdictPattern": "settings.keyLabel.board.verdictPattern",
  "board.blockedTemplate": "settings.keyLabel.board.blockedTemplate",
  "dispatch.provider": "settings.keyLabel.dispatch.provider",
  "dispatch.providers": "settings.keyLabel.dispatch.providers",
  "dispatch.permissionMode": "settings.keyLabel.dispatch.permissionMode",
  "dispatch.maxOpenIssues": "settings.keyLabel.dispatch.maxOpenIssues",
  "dispatch.backlog.enabled": "settings.keyLabel.dispatch.backlog.enabled",
  "dispatch.backlog.quotaPercent": "settings.keyLabel.dispatch.backlog.quotaPercent",
  "dispatch.backlog.maxPerRun": "settings.keyLabel.dispatch.backlog.maxPerRun",
  "dispatch.backlog.exclude": "settings.keyLabel.dispatch.backlog.exclude",
  "dispatch.nonBlocking.enabled": "settings.keyLabel.dispatch.nonBlocking.enabled",
  "dispatch.nonBlocking.waitMinutes": "settings.keyLabel.dispatch.nonBlocking.waitMinutes",
  "balancer.enabled": "settings.keyLabel.balancer.enabled",
  "balancer.loadWeight": "settings.keyLabel.balancer.loadWeight",
  "balancer.unknownHeadroom": "settings.keyLabel.balancer.unknownHeadroom",
  "quota.enabled": "settings.keyLabel.quota.enabled",
  "quota.pausePercent": "settings.keyLabel.quota.pausePercent",
  "quota.startWorkPercent": "settings.keyLabel.quota.startWorkPercent",
  "quota.weeklyAskPercent": "settings.keyLabel.quota.weeklyAskPercent",
  notify: "settings.keyLabel.notify",
  "notifications.quietHours": "settings.keyLabel.notifications.quietHours",
  "notifications.mergeWindow": "settings.keyLabel.notifications.mergeWindow",
  "notifications.rateLimit": "settings.keyLabel.notifications.rateLimit",
  "engine.snapshotIdleWebhookMaxSeconds": "settings.keyLabel.engine.snapshotIdleWebhookMaxSeconds",
  "engine.snapshotIdleNoWebhookMaxSeconds": "settings.keyLabel.engine.snapshotIdleNoWebhookMaxSeconds",
  "engine.intervalSeconds": "settings.keyLabel.engine.intervalSeconds",
  "engine.minTickGapSeconds": "settings.keyLabel.engine.minTickGapSeconds",
  "engine.cleanupArchivesPerTick": "settings.keyLabel.engine.cleanupArchivesPerTick",
  "engine.slowTickSeconds": "settings.keyLabel.engine.slowTickSeconds",
  "engine.startRetry.count": "settings.keyLabel.engine.startRetry.count",
  "engine.startRetry.delaysSeconds": "settings.keyLabel.engine.startRetry.delaysSeconds",
  "engine.transportFault.failures": "settings.keyLabel.engine.transportFault.failures",
  "engine.transportFault.windowMinutes": "settings.keyLabel.engine.transportFault.windowMinutes",
  "engine.hostLoad.enabled": "settings.keyLabel.engine.hostLoad.enabled",
  "engine.hostLoad.maxCpuPercent": "settings.keyLabel.engine.hostLoad.maxCpuPercent",
  "engine.hostLoad.maxLoadPerCore": "settings.keyLabel.engine.hostLoad.maxLoadPerCore",
  "engine.hostLoad.memoryPressure": "settings.keyLabel.engine.hostLoad.memoryPressure",
  "engine.hostLoad.holdMinutes": "settings.keyLabel.engine.hostLoad.holdMinutes",
  "engine.hostLoad.fseventsdMaxMB": "settings.keyLabel.engine.hostLoad.fseventsdMaxMB",
  "engine.hostLoad.testSlots": "settings.keyLabel.engine.hostLoad.testSlots",
  "state.keepDays": "settings.keyLabel.state.keepDays",
  "verifier.timeoutMinutes": "settings.keyLabel.verifier.timeoutMinutes",
  "verifier.failsTolerated": "settings.keyLabel.verifier.failsTolerated",
  "supervisor.provider": "settings.keyLabel.supervisor.provider",
  "supervisor.model": "settings.keyLabel.supervisor.model",
  "supervisor.effort": "settings.keyLabel.supervisor.effort",
  "supervisor.rotateAfterBriefs": "settings.keyLabel.supervisor.rotateAfterBriefs",
  "supervisor.rotateAfterHours": "settings.keyLabel.supervisor.rotateAfterHours",
  "supervisor.delivery.maxDeliveries": "settings.keyLabel.supervisor.delivery.maxDeliveries",
  "supervisor.delivery.windowMinutes": "settings.keyLabel.supervisor.delivery.windowMinutes",
  "permissions.askTimeout": "settings.keyLabel.permissions.askTimeout",
  "permissions.askTimeoutFatal": "settings.keyLabel.permissions.askTimeoutFatal",
  "permissions.readable": "settings.keyLabel.permissions.readable",
  "permissions.trustedDomains": "settings.keyLabel.permissions.trustedDomains",
  "permissions.loopbackPorts": "settings.keyLabel.permissions.loopbackPorts",
  "permissions.repeatedAllows.threshold": "settings.keyLabel.permissions.repeatedAllows.threshold",
  "permissions.repeatedAllows.window": "settings.keyLabel.permissions.repeatedAllows.window",
  "permissions.repeatedDenials.threshold": "settings.keyLabel.permissions.repeatedDenials.threshold",
  "permissions.repeatedDenials.window": "settings.keyLabel.permissions.repeatedDenials.window",
  labels: "settings.keyLabel.labels",
  checks: "settings.keyLabel.checks",
  docSkills: "settings.keyLabel.docSkills",
  "permissions.rules": "settings.keyLabel.permissions.rules",
  "permissions.policies": "settings.keyLabel.permissions.policies",
  "dispatch.capacity": "settings.keyLabel.dispatch.capacity",
  "dispatch.roles": "settings.keyLabel.dispatch.roles",
  "quota.providers": "settings.keyLabel.quota.providers",
  providers: "settings.keyLabel.providers",
  "mcp.servers": "settings.keyLabel.mcp.servers",
  "notifications.events": "settings.keyLabel.notifications.events",
  "stats.prices": "settings.keyLabel.stats.prices",
};

function humanizeSegment(key: string): string {
  const last = key.split(".").filter(Boolean).pop() ?? key;
  const words = last
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1).toLowerCase() : key;
}

export function keyLabel(key: string, t: Translate): string {
  const exact = STATIC_KEY_LABELS[key];
  if (exact) return t(exact);

  if (key.startsWith("checks.")) {
    return t("settings.keyLabel.checks.item", { name: key.slice("checks.".length) });
  }
  if (key.startsWith("docSkills.")) {
    return t("settings.keyLabel.docSkills.item", { lang: key.slice("docSkills.".length) });
  }
  if (key.startsWith("permissions.rules.")) {
    return t("settings.keyLabel.permissions.rules.item", { role: key.slice("permissions.rules.".length) });
  }
  if (key.startsWith("permissions.policies.")) {
    return t("settings.keyLabel.permissions.policies.item", { role: key.slice("permissions.policies.".length) });
  }
  if (key.startsWith("dispatch.capacity.")) {
    return t("settings.keyLabel.dispatch.capacity.item", { role: key.slice("dispatch.capacity.".length) });
  }
  if (key.startsWith("dispatch.roles.")) {
    return t("settings.keyLabel.dispatch.roles.item", { role: key.slice("dispatch.roles.".length) });
  }
  const quotaProvider = /^quota\.providers\.([^.]+)\.(.+)$/.exec(key);
  if (quotaProvider) {
    return t("settings.keyLabel.quota.provider.item", { provider: quotaProvider[1], field: quotaProvider[2] });
  }
  const providerField = /^providers\.([^.]+)\.(.+)$/.exec(key);
  if (providerField) {
    return t("settings.keyLabel.providers.item", { provider: providerField[1], field: providerField[2] });
  }
  const mcpField = /^mcp\.servers\.([^.]+)\.(.+)$/.exec(key);
  if (mcpField) {
    return t("settings.keyLabel.mcp.server.item", { name: mcpField[1], field: mcpField[2] });
  }
  const notifyEvent = /^notifications\.events\["([^"]+)"\]\.(.+)$/.exec(key);
  if (notifyEvent) {
    return t("settings.keyLabel.notifications.event.item", { event: notifyEvent[1], field: notifyEvent[2] });
  }
  const evaExp = /^repos\.[^.]+\.experiments\.eva\.(.+)$/.exec(key);
  if (evaExp) {
    return t("settings.keyLabel.experiments.eva.item", { field: evaExp[1] });
  }
  return humanizeSegment(key);
}

// Single-language source badge text matching report.language (never mixing localized level with English layer).
export function sourceBadgeText(row: Pick<ConfigKeyRow, "level" | "layer">, t: Translate): string {
  if (row.layer === "repo") return t("settings.source.repo");
  if (row.layer === "kit") return t("settings.source.kit");
  if (row.layer === "profile") return t("settings.source.profile");
  if (row.layer === "runtime") return t("settings.source.runtime");
  if (row.layer === "host") return t("settings.source.host");
  if (row.layer === "local-rules") return t("settings.source.localRules");
  if (row.layer === "settings" || row.layer.startsWith("settings:")) return t("settings.source.settings");
  if (row.level === "repo") return t("settings.source.repo");
  if (row.level === "kit") return t("settings.source.kit");
  return t("settings.source.settings");
}

export type FormattedValue =
  | { kind: "secret"; state: "set" | "not set"; text: string }
  | { kind: "none"; text: string }
  | { kind: "text"; text: string; mono?: boolean }
  | { kind: "chips"; items: string[]; mono?: boolean }
  | { kind: "lines"; items: string[]; mono?: boolean };

function plainScalar(value: unknown, t: Translate): string {
  if (value === null || value === undefined) return t("common.none");
  if (typeof value === "boolean") return value ? t("settings.value.on") : t("settings.value.off");
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value.trim() === "" ? t("common.none") : value;
  if (Array.isArray(value)) {
    if (value.length === 0) return t("common.none");
    return value.map((item) => plainScalar(item, t)).join(", ");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return t("common.none");
    return entries.map(([k, v]) => `${k}: ${plainScalar(v, t)}`).join(", ");
  }
  return String(value);
}

function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length === 0;
  return false;
}

function formatObjectItem(item: Record<string, unknown>, t: Translate): string {
  const used = new Set<string>();
  let head: string | null = null;
  if (typeof item.name === "string") {
    used.add("name");
    if (Array.isArray(item.paths) && item.paths.length > 0) {
      used.add("paths");
      head = `${item.name} (${item.paths.map((p) => plainScalar(p, t)).join(", ")})`;
    } else if (typeof item.group === "string") {
      used.add("group");
      head = `${item.name} (${item.group})`;
    } else {
      head = item.name;
    }
  } else if (typeof item.path === "string") {
    used.add("path");
    if (Array.isArray(item.lockfiles) && item.lockfiles.length > 0) {
      used.add("lockfiles");
      head = `${item.path} (${item.lockfiles.map((l) => plainScalar(l, t)).join(", ")})`;
    } else {
      head = item.path;
    }
  } else if (typeof item.decision === "string" && typeof item.match === "string") {
    used.add("decision");
    used.add("match");
    head = `${item.decision}: ${item.match}`;
  } else if (typeof item.command === "string") {
    used.add("command");
    if (Array.isArray(item.paths) && item.paths.length > 0) {
      used.add("paths");
      head = `${item.command} (${item.paths.map((p) => plainScalar(p, t)).join(", ")})`;
    } else {
      head = item.command;
    }
  }
  if (head === null) return plainScalar(item, t);
  const extras = Object.entries(item)
    .filter(([k, v]) => !used.has(k) && !isEmptyValue(v))
    .map(([k, v]) => `${k}: ${plainScalar(v, t)}`);
  return extras.length > 0 ? [head, ...extras].join(" · ") : head;
}

const MONO_KEYS = new Set([
  "assetBranch",
  "branchPrefix",
  "worktreeDir",
  "dependsPattern",
  "approveCommand",
  "verifierMemory",
  "board.verdictPattern",
  "testContainer.image",
  "testContainer.dockerfile",
  "testContainer.setup",
  "commands.test",
  "commands.setup",
  "commands.deploy",
  "selfReview.skill",
  "designSkills.primary",
  "submit.language",
  "report.language",
  "report.timeZone",
]);

function isMonoKey(key: string): boolean {
  return MONO_KEYS.has(key) || key.startsWith("checks.") || key.startsWith("docSkills.");
}

// Formats a read-only config row without raw JSON. Secrets are checked first and never leak values.
export function formatReadOnlyValue(
  row: Pick<ConfigKeyRow, "key" | "value" | "secret">,
  t: Translate,
): FormattedValue {
  if (row.secret) {
    return {
      kind: "secret",
      state: row.secret,
      text: row.secret === "set" ? t("settings.key.set") : t("settings.key.notSet"),
    };
  }
  const { value } = row;
  if (value === null || value === undefined) {
    return { kind: "none", text: t("common.none") };
  }
  if (typeof value === "boolean") {
    return { kind: "text", text: value ? t("settings.value.on") : t("settings.value.off") };
  }
  if (typeof value === "number") {
    return { kind: "text", text: String(value), mono: true };
  }
  if (typeof value === "string") {
    if (value.trim() === "") return { kind: "none", text: t("common.none") };
    return { kind: "text", text: value, mono: isMonoKey(row.key) };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: "none", text: t("common.none") };
    const allPrimitive = value.every((v) => v === null || (typeof v !== "object"));
    if (allPrimitive) {
      const items = value.map((v) => plainScalar(v, t));
      const useChips = items.length <= 8 && items.every((s) => s.length <= 36);
      return { kind: useChips ? "chips" : "lines", items, mono: true };
    }
    const items = value.map((v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? formatObjectItem(v as Record<string, unknown>, t)
        : plainScalar(v, t),
    );
    return { kind: "lines", items };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return { kind: "none", text: t("common.none") };
    const items = entries.map(([k, v]) => `${k}: ${plainScalar(v, t)}`);
    return { kind: "lines", items };
  }
  return { kind: "text", text: String(value) };
}

// Engine notes other than the redundant "not set" (which unset values already display as localized "None").
export function rowNote(row: Pick<ConfigKeyRow, "note">): string | null {
  if (!row.note || row.note === "not set") return null;
  return row.note;
}
