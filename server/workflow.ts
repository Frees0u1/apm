import YAML from "yaml";
import { BLOCKED_TEMPLATE, DEFAULT_WORKFLOW, DUPLICATE_TITLE_MODES, INTAKE_STATES, LABEL_GROUPS, LANGUAGE_TAG, unblockProblem, workflowSchema, type RepoWorkflow, type Workflow } from "../shared/contracts.ts";
import { assetBranchErrors, applyRenamedKeys, guidanceErrors } from "../shared/config-schema.mjs";
import { staleStateErrors } from "../shared/state-rename.mjs";
import { canonicalConfigStates } from "../shared/state-alias.mjs";
import { ignore } from "../shared/ignore.mjs";
import { firstLine } from "../shared/helpers.mjs";
import { E1, LEGACY_REPO_CONFIG_PATH, REPO_CONFIG_PATH, REPO_CONFIG_PATHS, W2 } from "../shared/repo-config.mjs";
import { gh } from "./gh.ts";
import { ttlCache } from "./ttl-cache.ts";

// The workflow kit's shared file, read from each repository's default branch (workflow/spec/config.md, section P6):
// the new path first, the old path second. Each developer's own .github/apm.yml is git-ignored, so GitHub has only
// the shared file; a repository from before the split may still have a committed .github/apm.yml, which is read last,
// when there is no shared file.
export const WORKFLOW_FILES = [...REPO_CONFIG_PATHS, ".github/apm.yml"];
const WORKFLOW_FILE = "the APM config";
// The kit's protocol fixes the blocked state's name and markers; only the comment template is configurable.
const BLOCKED_LABEL = "Blocked";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

// Missing file (null) -> the defaults. Invalid YAML -> the defaults and an error. A bad key -> that key's
// default and an error naming it; the other keys still apply. A renamed key (intake.language) is a warning, not an
// error: its value applies under the new name, the way the CLI reads it (shared/config-schema.mjs applyRenamedKeys).
export function resolveWorkflow(text: string | null): { workflow: Workflow; error: string | null; warning: string | null } {
  if (text === null) return { workflow: DEFAULT_WORKFLOW, error: null, warning: null };
  let doc: Raw | null;
  try {
    doc = obj(YAML.parse(text) ?? {});
    if (!doc) throw new Error("not a mapping");
  } catch (e) {
    return { workflow: DEFAULT_WORKFLOW, error: `${WORKFLOW_FILE} is not valid YAML (${firstLine(e)}); using defaults`, warning: null };
  }
  const renamed = applyRenamedKeys(doc);
  doc = renamed.raw;
  const board = obj(doc.board) ?? {};
  // A state the kit renamed is read under its new name, as the CLI does (workflow/lib/config.mjs).
  const renamedStates = canonicalConfigStates({ labels: doc.labels, unblockTo: board.unblockTo });
  if (renamedStates.warnings.length) {
    doc.labels = renamedStates.labels;
    board.unblockTo = renamedStates.unblockTo;
  }
  const allWarnings = [...renamed.warnings, ...renamedStates.warnings];
  const warning = allWarnings.length ? `${WORKFLOW_FILE}: ${allWarnings.join("; ")}` : null;
  // The same rules as the CLI's validator (workflow/lib/config.mjs), checked before the schema: a test keeps them aligned.
  const errors: string[] = [];
  if (doc.approveCommand !== undefined && !(typeof doc.approveCommand === "string" && /^\S+$/.test(doc.approveCommand))) {
    errors.push("approveCommand: one word, e.g. /approve");
    delete doc.approveCommand;
  }
  // A bad guidance value is dropped (the schema then gives ""), and its error shows in About, as the CLI reports it.
  if (doc.guidance !== undefined) {
    const bad = guidanceErrors(doc.guidance);
    errors.push(...bad);
    if (bad.length) delete doc.guidance;
  }
  if (board.blockedTemplate !== undefined && board.blockedTemplate !== "" && !(typeof board.blockedTemplate === "string" && board.blockedTemplate.startsWith("<!-- apm:blocked -->"))) {
    errors.push("board.blockedTemplate: starts with <!-- apm:blocked -->");
    delete board.blockedTemplate;
  }
  // Unset is quiet here (the board then trusts only the signed-in user as a PR author); the CLI requires the key.
  if (doc.maintainers !== undefined && !(Array.isArray(doc.maintainers) && doc.maintainers.length && doc.maintainers.every((m) => typeof m === "string"))) {
    errors.push("maintainers: list at least one GitHub login");
    delete doc.maintainers;
  }
  if (doc.assetBranch !== undefined) {
    const bad = assetBranchErrors(doc.assetBranch);
    errors.push(...bad);
    if (bad.length) doc.assetBranch = "";
  }
  if (doc.branchPrefix !== undefined && !(typeof doc.branchPrefix === "string" && doc.branchPrefix)) {
    errors.push("branchPrefix: required");
    delete doc.branchPrefix;
  }
  const states = Array.isArray(doc.labels) ? doc.labels.map(obj).filter((l) => l?.group === "state").map((l) => l!.name) : [];
  // The same error as the CLI's for a config that still names the renamed state (workflow/lib/config.mjs).
  errors.push(...staleStateErrors({ labels: doc.labels, unblockTo: board.unblockTo }));
  // Labels: an entry without a name or with an unknown group is dropped with an error; the others still apply.
  const labels: Raw[] = [];
  if (doc.labels !== undefined && !Array.isArray(doc.labels)) errors.push("labels: a list");
  else (doc.labels as unknown[] | undefined)?.forEach((x, i) => {
    const l = obj(x);
    const at = `labels[${i}]${typeof l?.name === "string" && l.name ? ` (${l.name})` : ""}`;
    if (!l || typeof l.name !== "string" || !l.name) return errors.push(`${at}: needs a name`);
    if (!(LABEL_GROUPS as readonly unknown[]).includes(l.group)) return errors.push(`${at}: group must be one of ${LABEL_GROUPS.join(", ")}`);
    labels.push({ name: l.name, group: l.group, description: typeof l.description === "string" ? l.description : "" });
  });
  if (doc.issueTypes !== undefined && !(Array.isArray(doc.issueTypes) && doc.issueTypes.every((t) => typeof t === "string"))) {
    errors.push("issueTypes: a list of type names");
    delete doc.issueTypes;
  }
  let intake: Raw | undefined;
  if (doc.intake !== undefined && doc.intake !== null) {
    intake = obj(doc.intake) ? { ...obj(doc.intake) } : undefined;
    if (!intake) errors.push("intake: a mapping of state and guidance");
    else {
      const known = states.length ? states : DEFAULT_WORKFLOW.stateLabels;
      if (intake.state !== undefined && !((INTAKE_STATES as readonly unknown[]).includes(intake.state) && known.includes(intake.state as string))) {
        errors.push("intake.state: Triage or Backlog, and one of the state labels");
        delete intake.state;
      }
      if (intake.guidance !== undefined && typeof intake.guidance !== "string") {
        errors.push("intake.guidance: a string");
        delete intake.guidance;
      }
      if (intake.duplicateTitle !== undefined && !(DUPLICATE_TITLE_MODES as readonly unknown[]).includes(intake.duplicateTitle)) {
        errors.push(`intake.duplicateTitle: one of ${DUPLICATE_TITLE_MODES.join(", ")}`);
        delete intake.duplicateTitle;
      }
    }
  }
  let submit: Raw | undefined;
  if (doc.submit !== undefined && doc.submit !== null) {
    submit = obj(doc.submit) ? { ...obj(doc.submit) } : undefined;
    if (!submit) errors.push("submit: a mapping with {language}");
    else if (submit.language !== undefined && !(typeof submit.language === "string" && LANGUAGE_TAG.test(submit.language))) {
      errors.push("submit.language: a language tag such as en or zh-CN");
      delete submit.language;
    }
  }
  const candidate: Raw = {
    stateLabels: states.length ? states : undefined,
    verdictPattern: board.verdictPattern,
    blocked: { label: BLOCKED_LABEL, template: board.blockedTemplate || BLOCKED_TEMPLATE, unblockTo: board.unblockTo },
    selfApprove: doc.approveCommand,
    guidance: doc.guidance,
    intake,
    submit,
    issueTypes: doc.issueTypes,
    labels,
    maintainers: doc.maintainers,
    appSlug: doc.identity === "app" && typeof doc.appSlug === "string" ? doc.appSlug : undefined,
    assetBranch: doc.assetBranch,
    branchPrefix: doc.branchPrefix,
  };
  // The YAML keys behind each workflow field, for error messages.
  const KEY: Record<string, string> = {
    stateLabels: "labels", verdictPattern: "board.verdictPattern", selfApprove: "approveCommand",
    "blocked.template": "board.blockedTemplate", "blocked.unblockTo": "board.unblockTo",
  };
  for (let i = 0; i < 5; i++) {
    const parsed = workflowSchema.safeParse(candidate);
    if (parsed.success) {
      const problem = unblockProblem(parsed.data);
      if (problem && candidate.blocked && (candidate.blocked as Raw).unblockTo !== undefined) {
        errors.push(`board.unblockTo: ${problem}`);
        (candidate.blocked as Raw).unblockTo = undefined;
        continue;
      }
      return { workflow: parsed.data, error: errors.length ? `${WORKFLOW_FILE}: ${errors.join("; ")}; using defaults for these` : null, warning };
    }
    // Drop every field with a problem, then try again with its default.
    for (const issue of parsed.error.issues) {
      const [top, sub] = issue.path.map(String);
      const nested = (top === "blocked" || top === "intake" || top === "submit") && sub && candidate[top];
      const field = nested ? `${top}.${sub}` : top;
      errors.push(`${KEY[field] ?? field}: ${issue.message}`);
      if (nested) (candidate[top] as Raw)[sub] = undefined;
      else candidate[top] = undefined;
    }
  }
  return { workflow: DEFAULT_WORKFLOW, error: `${WORKFLOW_FILE}: ${errors.join("; ")}; using defaults`, warning };
}

const TTL_MS = 60_000;
// Only the entry that is still current becomes the last good value, so a read that began before a clear never replaces a newer one.
const cache = ttlCache<RepoWorkflow>({ ttl: TTL_MS, max: 64, onValue: (repo, v) => { lastGood.set(repo, v); } });
// Settings asks for fresh values, so an edited .github/apm.yml shows at once there.
export const clearWorkflowCache = () => cache.clear();
// Drops the last good config of one repository, so the list reads it again and reports a failure instead of the old value.
// The cache entry goes too: its load, still running, would otherwise put the last good value back.
export const forgetWorkflow = (repo: string) => { lastGood.delete(repo); cache.delete(repo); };

// The last good config of a repository, at once and with no read; undefined before the first good read.
export const peekWorkflow = (repo: string): RepoWorkflow | undefined => lastGood.get(repo);

// For Settings and About: the configs from the one-minute cache; with fresh, every file is read from GitHub again.
export function readWorkflows(repos: string[], fresh = false): Promise<RepoWorkflow[]> {
  if (fresh) clearWorkflowCache();
  return allWorkflows(repos);
}

// For Settings: one repository that cannot be read shows its error with defaults, without hiding the others.
async function allWorkflows(repos: string[]): Promise<RepoWorkflow[]> {
  const results = await Promise.allSettled(repos.map(repoWorkflow));
  return results.map((r, i) => (r.status === "fulfilled" ? r.value : {
    repo: repos[i], source: "defaults", file: null, url: `https://github.com/${repos[i]}`, workflow: DEFAULT_WORKFLOW,
    error: `Could not read ${WORKFLOW_FILE}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
  }));
}

// Cached briefly so a board refresh reads each repository's file once a minute at most.
export function repoWorkflow(repo: string): Promise<RepoWorkflow> {
  return cache(repo, false, () => fetchWorkflow(repo));
}

// For the board lists: the last good value at once, refreshed in the background once the 60 s cache has expired. With no
// value yet it waits for the read. Moves, replies and Settings keep repoWorkflow, so they never act on an old config.
const lastGood = new Map<string, RepoWorkflow>();
export function listWorkflow(repo: string): Promise<RepoWorkflow> {
  const last = lastGood.get(repo);
  if (!last) return repoWorkflow(repo);
  repoWorkflow(repo).catch((e) => ignore("a failed refresh keeps the last config", e));
  return Promise.resolve(last);
}

// submit.language is a repository default that a profile or a runtime override can replace, so the effective value comes
// from the config view of the checkout. With no checkout, a failed read or a value that is not a language tag, the
// repository file value stays. This never throws.
type LanguageRead = (repo: string) => Promise<string | null | undefined>;
export async function withEffectiveLanguage(w: RepoWorkflow, read: LanguageRead): Promise<RepoWorkflow> {
  try {
    const language = await read(w.repo);
    if (typeof language !== "string" || !LANGUAGE_TAG.test(language) || language === w.workflow.submit.language) return w;
    return { ...w, workflow: { ...w.workflow, submit: { ...w.workflow.submit, language } } };
  } catch (e) {
    ignore("a failed config read keeps the repository value of submit.language", e);
    return w;
  }
}
export const withEffectiveLanguages = (list: RepoWorkflow[], read: LanguageRead) => Promise.all(list.map((w) => withEffectiveLanguage(w, read)));

// Whether the old shared file exists beside the new one, for W2 (one extra call). An error other than a 404 gives no
// warning: W2 tells a maintainer to remove a file, so it needs an answer that says the file is there.
async function oldFileExists(repo: string): Promise<boolean> {
  try {
    await gh(["api", `repos/${repo}/contents/${LEGACY_REPO_CONFIG_PATH}`, "-H", "Accept: application/vnd.github.raw+json"]);
    return true;
  } catch (e) {
    ignore("a failed probe gives no W2: only an answer that says the file exists does", e);
    return false;
  }
}

async function fetchWorkflow(repo: string): Promise<RepoWorkflow> {
  for (const file of WORKFLOW_FILES) {
    let text: string;
    try {
      text = await gh(["api", `repos/${repo}/contents/${file}`, "-H", "Accept: application/vnd.github.raw+json"]);
    } catch (e) {
      if (!/^Not Found$|HTTP 404/.test((e as Error).message)) throw e;
      continue;
    }
    if (file === LEGACY_REPO_CONFIG_PATH) {
      return { repo, source: "file", file, url: `https://github.com/${repo}/blob/HEAD/${file}`, error: E1, warning: null, workflow: resolveWorkflow(null).workflow };
    }
    const resolved = resolveWorkflow(text);
    // The v1 file .github/apm.yml gets neither warning.
    const layout: string[] = [];
    if (file === REPO_CONFIG_PATH && (await oldFileExists(repo))) layout.push(W2);
    const warning = [...layout, resolved.warning].filter(Boolean).join("; ") || null;
    return { repo, source: "file", file, url: `https://github.com/${repo}/blob/HEAD/${file}`, error: resolved.error, warning, workflow: resolved.workflow };
  }
  const { workflow, error, warning } = resolveWorkflow(null);
  return { repo, source: "defaults", file: null, url: `https://github.com/${repo}`, error, warning, workflow };
}
