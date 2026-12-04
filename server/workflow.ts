import YAML from "yaml";
import { BLOCKED_TEMPLATE, DEFAULT_WORKFLOW, unblockProblem, workflowSchema, type RepoWorkflow, type Workflow } from "../shared/contracts.ts";
import { gh } from "./gh.ts";

// The workflow kit's file, read from each repository's default branch (workflow/spec/config.md).
export const WORKFLOW_FILE = ".github/apm.yml";
// The kit's protocol fixes the blocked state's name and markers; only the comment template is configurable.
const BLOCKED_LABEL = "Blocked";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);

// Missing file (null) -> the defaults. Invalid YAML -> the defaults and an error. A bad key -> that key's
// default and an error naming it; the other keys still apply.
export function resolveWorkflow(text: string | null): { workflow: Workflow; error: string | null } {
  if (text === null) return { workflow: DEFAULT_WORKFLOW, error: null };
  let doc: Raw | null;
  try {
    doc = obj(YAML.parse(text) ?? {});
    if (!doc) throw new Error("not a mapping");
  } catch (e) {
    return { workflow: DEFAULT_WORKFLOW, error: `${WORKFLOW_FILE} is not valid YAML (${(e as Error).message.split("\n")[0]}); using defaults` };
  }
  const board = obj(doc.board) ?? {};
  // The same rules as the CLI's validator (workflow/lib/config.mjs), checked before the schema: a test keeps them aligned.
  const errors: string[] = [];
  if (doc.approveCommand !== undefined && !(typeof doc.approveCommand === "string" && /^\S+$/.test(doc.approveCommand))) {
    errors.push("approveCommand: one word, e.g. /approve");
    delete doc.approveCommand;
  }
  if (board.blockedTemplate !== undefined && board.blockedTemplate !== "" && !(typeof board.blockedTemplate === "string" && board.blockedTemplate.startsWith("<!-- apm:blocked -->"))) {
    errors.push("board.blockedTemplate: starts with <!-- apm:blocked -->");
    delete board.blockedTemplate;
  }
  const states = Array.isArray(doc.labels) ? doc.labels.map(obj).filter((l) => l?.group === "state").map((l) => l!.name) : [];
  const candidate: Raw = {
    stateLabels: states.length ? states : undefined,
    verdictPattern: board.verdictPattern,
    blocked: { label: BLOCKED_LABEL, template: board.blockedTemplate || BLOCKED_TEMPLATE, unblockTo: board.unblockTo },
    selfApprove: doc.approveCommand,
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
      return { workflow: parsed.data, error: errors.length ? `${WORKFLOW_FILE}: ${errors.join("; ")}; using defaults for these` : null };
    }
    // Drop every field with a problem, then try again with its default.
    for (const issue of parsed.error.issues) {
      const [top, sub] = issue.path.map(String);
      const field = top === "blocked" && sub ? `blocked.${sub}` : top;
      errors.push(`${KEY[field] ?? field}: ${issue.message}`);
      if (top === "blocked" && sub) (candidate.blocked as Raw)[sub] = undefined;
      else candidate[top] = undefined;
    }
  }
  return { workflow: DEFAULT_WORKFLOW, error: `${WORKFLOW_FILE}: ${errors.join("; ")}; using defaults` };
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<RepoWorkflow> }>();
// Settings asks for fresh values, so an edited .github/apm.yml shows at once there.
export const clearWorkflowCache = () => cache.clear();

// For Settings: one repository that cannot be read shows its error with defaults, without hiding the others.
export async function allWorkflows(repos: string[]): Promise<RepoWorkflow[]> {
  const results = await Promise.allSettled(repos.map(repoWorkflow));
  return results.map((r, i) => (r.status === "fulfilled" ? r.value : {
    repo: repos[i], source: "defaults", url: `https://github.com/${repos[i]}`, workflow: DEFAULT_WORKFLOW,
    error: `Could not read ${WORKFLOW_FILE}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
  }));
}

// Cached briefly so a board refresh reads each repository's file once a minute at most.
export function repoWorkflow(repo: string): Promise<RepoWorkflow> {
  const hit = cache.get(repo);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = fetchWorkflow(repo);
  cache.set(repo, { at: Date.now(), value });
  value.catch(() => cache.delete(repo));
  return value;
}

async function fetchWorkflow(repo: string): Promise<RepoWorkflow> {
  const url = `https://github.com/${repo}/blob/HEAD/${WORKFLOW_FILE}`;
  let text: string | null;
  try {
    text = await gh(["api", `repos/${repo}/contents/${WORKFLOW_FILE}`, "-H", "Accept: application/vnd.github.raw+json"]);
  } catch (e) {
    if (!/^Not Found$|HTTP 404/.test((e as Error).message)) throw e;
    text = null;
  }
  const { workflow, error } = resolveWorkflow(text);
  return { repo, source: text === null ? "defaults" : "file", url, error, workflow };
}
