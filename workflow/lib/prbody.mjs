// What the PR body checks (`apm-flow corrections`, `apm-flow artifacts`) read: the body, the changed files and the
// `verification` entries of the base. A PR number reads GitHub only (the full paged file list, and the base branch's
// config from the API: a local `origin/*` ref is shared by every worktree and an agent can move it); `--body-file`
// reads a draft body, the local diff against `--base` and that ref's config.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import * as review from "./review.mjs";
import { readRepoConfigText, REPO_CONFIG_PATHS } from "../../shared/repo-config.mjs";

// The config of the base, in the order of section P6 (spec config.md): a missing path falls through, any other error stops.
const missingInGit = (e) => /exists on disk, but not in|does not exist in|path '.*' does not exist/.test(String(e?.stderr));
const missingOnGitHub = (e) => /\b404\b|Not Found/i.test(String(e?.stderr ?? e?.message ?? e));
function readConfigText(read, missing) {
  const found = readRepoConfigText((rel) => {
    try {
      return read(rel);
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  });
  if (!found) throw new Error(`neither ${REPO_CONFIG_PATHS.join(" nor ")} exists on the base`);
  return found.text;
}

// The `verification` entries and the `checks` of one config file's text.
const entriesOf = (raw) => {
  const doc = YAML.parse(raw);
  const entries = doc?.verification;
  const checks = doc?.checks;
  return { verification: Array.isArray(entries) ? entries : [], checks: checks && typeof checks === "object" && !Array.isArray(checks) ? checks : {} };
};

// { body, files, verification, checks }: `verification` and `checks` are read only when `withEntries` is set.
export function correctionComments(gh, pr) {
  if (!pr) {
    try {
      pr = gh.json("pr", "view", "--json", "number").number;
    } catch (error) {
      if (/no pull requests found for branch/i.test(error.message)) return [];
      throw error;
    }
  }
  return gh.issueItems(pr);
}

export function readPrInputs({ root, gh, sub, bodyFile, base, usage, withEntries = false }) {
  if (bodyFile) {
    const ref = base || review.defaultBase(root);
    const entries = withEntries ? entriesOf(readConfigText((rel) => execFileSync("git", ["show", `${ref}:${rel}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), missingInGit)) : { verification: [], checks: {} };
    return { body: fs.readFileSync(path.resolve(bodyFile), "utf8"), files: review.changedFiles(root, ref), ...entries };
  }
  if (!/^\d+$/.test(sub || "")) throw new Error(usage);
  const pr = gh.json("pr", "view", sub, "--json", "body,baseRefName,headRefName");
  const files = gh.list(`repos/{owner}/{repo}/pulls/${sub}/files?per_page=100`).map((f) => f.filename);
  let entries = { verification: [], checks: {} };
  if (withEntries) {
    entries = entriesOf(
      readConfigText((rel) => {
        const file = gh.json("api", `repos/{owner}/{repo}/contents/${rel}?ref=${encodeURIComponent(pr.baseRefName)}`);
        return Buffer.from(file?.content || "", "base64").toString("utf8");
      }, missingOnGitHub),
    );
  }
  return { body: pr.body || "", files, headRefName: pr.headRefName ?? null, ...entries };
}
