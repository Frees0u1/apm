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
  "commands.coverage.command",
  "commands.coverage.lcov",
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
