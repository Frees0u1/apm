// Shared fixtures of the workflow-engine-cleanup tests: a temporary bare "remote", a clone with issue worktrees, and the engine run records.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
export const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
export const PREFIX = "agent/issue-";
export const NOW = Date.parse("2026-12-12T10:00:00Z");

export function world(t, { gh = {}, store = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cleanup-issue-1-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const remote = path.join(tmp, "remote.git");
  const root = path.join(tmp, "root");
  const dir = path.join(tmp, "state");
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, root], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  const archived = [];
  const spaces = [];
  const closedIssues = new Set(gh.closed ?? []);
  const merged = gh.merged ?? {};
  const engine = {
    dir, state: filesState(dir), root, repo: "acme/widgets", now: () => NOW, store, cleanup: true,
    config: { ...base, root, branchPrefix: PREFIX },
    backends: { memory: { archive: async (h) => archived.push(h.agentId), archiveWorkspace: async (id) => spaces.push(id) } },
    gh: {
      json: (...args) => {
        if (args[0] === "api") {
          const n = Number(args[1].split("/").at(-1));
          return { number: n, state: closedIssues.has(n) ? "closed" : "open", state_reason: gh.reasons?.[n] ?? null, labels: (gh.labels?.[n] ?? []).map((name) => ({ name })), repository_url: "https://api.github.com/repos/acme/widgets" };
        }
        const branch = args[args.indexOf("--head") + 1];
        return (merged[branch] ?? []).map((headRefOid) => ({ headRefOid }));
      },
    },
  };
  const tree = (n, { push = true } = {}) => {
    const wt = path.join(root, ".worktrees", `issue-${n}`);
    git(root, "worktree", "add", "-q", "-b", `${PREFIX}${n}`, wt, "main");
    fs.mkdirSync(path.join(wt, "node_modules"));
    fs.writeFileSync(path.join(wt, "node_modules", "x.js"), "x");
    if (push) git(wt, "push", "-q", "origin", `${PREFIX}${n}`);
    return wt;
  };
  const run = (n, role, { agentId, workspaceId, state = "cancelled", archivedAt = null }) => {
    const r = runs.newRun({ repo: "acme/widgets", issue: n, pr: null, role, phase: runs.ROLE_PHASE[role], startedBy: { kind: "engine" } }, NOW);
    r.state = state;
    r.backend = { kind: "memory", agentId, workspaceId };
    if (archivedAt) r.archived = archivedAt;
    runs.createRun(dir, r, NOW);
    return r.run;
  };
  const snap = (issues = [], prs = []) => ({ at: new Date(NOW).toISOString(), issues: issues.map((number) => ({ number, labels: [] })), prs });
  return { engine, dir, root, archived, spaces, tree, run, snap, closedIssues };
}

export const listed = (root) => git(root, "worktree", "list", "--porcelain");
// Exact path match on the `worktree <path>` lines; `dir` is a realpath (git reports realpaths).
export const listsWorktree = (root, dir) => listed(root).split("\n").includes(`worktree ${dir}`);
