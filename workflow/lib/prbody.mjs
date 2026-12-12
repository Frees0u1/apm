// What the PR body checks (`apm-flow corrections`, `apm-flow artifacts`) read: the body, the changed files and the base
// ref. A PR number reads GitHub; `--body-file` reads a draft body and the local diff against `--base`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import * as review from "./review.mjs";

export function readPrInputs({ root, gh, sub, bodyFile, base, usage }) {
  if (bodyFile) {
    const ref = base || review.defaultBase(root);
    return { body: fs.readFileSync(path.resolve(bodyFile), "utf8"), files: review.changedFiles(root, ref), base: ref };
  }
  if (!/^\d+$/.test(sub || "")) throw new Error(usage);
  const pr = gh.json("pr", "view", sub, "--json", "body,files,baseRefName");
  return { body: pr.body || "", files: (pr.files || []).map((f) => f.path), base: `origin/${pr.baseRefName}` };
}

// The `verification` entries of the base ref's config, never the PR's own copy, which could weaken the rule.
export function baseVerification(root, base) {
  const raw = execFileSync("git", ["show", `${base}:.github/apm.example.yml`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const entries = YAML.parse(raw)?.verification;
  return Array.isArray(entries) ? entries : [];
}
