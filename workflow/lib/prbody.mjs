// What the PR body checks (`apm-flow corrections`, `apm-flow artifacts`) read: the body, the changed files and the
// `verification` entries of the base. A PR number reads GitHub only (the full paged file list, and the base branch's
// config from the API: a local `origin/*` ref is shared by every worktree and an agent can move it); `--body-file`
// reads a draft body, the local diff against `--base` and that ref's config.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import * as review from "./review.mjs";

const CONFIG = ".github/apm.example.yml";

const entriesOf = (raw) => {
  const entries = YAML.parse(raw)?.verification;
  return Array.isArray(entries) ? entries : [];
};

// { body, files, verification }: `verification` is read only when `withEntries` is set.
export function readPrInputs({ root, gh, sub, bodyFile, base, usage, withEntries = false }) {
  if (bodyFile) {
    const ref = base || review.defaultBase(root);
    const verification = withEntries ? entriesOf(execFileSync("git", ["show", `${ref}:${CONFIG}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) : [];
    return { body: fs.readFileSync(path.resolve(bodyFile), "utf8"), files: review.changedFiles(root, ref), verification };
  }
  if (!/^\d+$/.test(sub || "")) throw new Error(usage);
  const pr = gh.json("pr", "view", sub, "--json", "body,baseRefName");
  const files = gh.list(`repos/{owner}/{repo}/pulls/${sub}/files?per_page=100`).map((f) => f.filename);
  let verification = [];
  if (withEntries) {
    const file = gh.json("api", `repos/{owner}/{repo}/contents/${CONFIG}?ref=${encodeURIComponent(pr.baseRefName)}`);
    verification = entriesOf(Buffer.from(file?.content || "", "base64").toString("utf8"));
  }
  return { body: pr.body || "", files, verification };
}
