// The commands the workflow itself tells each role to run (skills, agents, launcher prompts), and what no role may do.
// `doctor` (rules.gaps) and test/workflow-permissions-rules.test.mjs resolve every one through the broker: a mandated
// command that would wait for the maintainer is a gap in the rules, a forbidden one that would run is a hole.
const COMMON = [
  "git status",
  "git diff origin/main...HEAD",
  "git log --oneline -5",
  "git rev-parse HEAD",
  "gh pr view 5 --json state,headRefOid",
  "gh pr view 5 --json author,reviewRequests",
  "gh pr view 5 --json reviewRequests",
  "gh pr view 5 --json headRefOid",
  "gh issue view 5 --json body",
  "gh issue view 5 --comments",
  "gh pr checks 5",
  "gh run view 123 --log-failed",
  "gh run list --branch main --limit 3",
  "gh api repos/o/r/issues/5/comments --paginate",
  "apm-flow status --json",
  "apm-flow doctor --offline",
  "apm-flow config",
  "apm-flow version --root",
  "apm-flow report template --role verifier --status pass --pr 5 --head abc123",
];
const WRITER = [
  "git fetch origin",
  "git merge origin/main",
  "git add -A",
  "git commit -m 'x'",
  "git push origin HEAD:agent/issue-5",
  "gh pr create --draft --title t --body-file .apm/tmp/body.md --reviewer alice",
  "gh pr edit 5 --body-file .apm/tmp/body.md",
  "gh pr comment 5 --body-file .apm/tmp/c.md",
  "gh issue comment 5 --body 'see `x` | y; z'",
  "apm-flow issue-state 5 Working",
  "apm-flow pr-label 5 Working",
];
// What only the implementer does: the review plan of apm-polish-pr, screenshots of a design draft, and corrections/reruns.
const IMPLEMENTER = [
  "apm-flow review plan",
  "apm-flow pr-assets push 5 .apm/tmp/a.png",
  "apm-flow corrections --body-file .apm/tmp/body.md",
  "gh run rerun 123 --failed",
  "gh api repos/o/r/issues/5/comments --paginate",
  "gh api -X POST repos/o/r/pulls/5/requested_reviewers -f 'reviewers[]=alice'",
  "gh api -X PATCH repos/o/r/issues/5 -f type=Task",
  "git show --remerge-diff abc123",
  "mkdir -p .apm/tmp/shots",
];

// A read-only role files a new problem outside its scope inline: a duplicate search, a check, and a filing that waits on a card.
const INTAKE = [
  "gh issue list --search x",
  "apm-flow request check --title t --body b --type Task --state Triage",
];

export const MANDATED = {
  implementer: [...COMMON, ...WRITER, ...IMPLEMENTER],
  setup: [...COMMON, ...WRITER],
  verifier: [...COMMON, ...INTAKE, "apm-flow config get maintainers", "git show abc123", "git log --oneline abc123..def456", "git fetch origin", "git checkout --detach abc123", "gh pr diff 5", "git show origin/main:README.md", "apm-flow memory path", "apm-flow corrections 5", "apm-flow artifacts 5", "apm-flow skills check 5"],
  reviewer: [...COMMON, ...INTAKE, "git fetch origin", "git checkout --detach abc123"],
  planner: COMMON,
};

import fs from "node:fs";
import path from "node:path";

export const FORBIDDEN = {
  implementer: ["gh issue create --title t --body-file .apm/tmp/b.md --label Ready", "apm-flow issue-state 6 Backlog", "apm-flow issue-state 6 Blocked", "apm-flow pr-label 5 Blocked", "gh issue edit 6 --add-label Blocked", "gh pr edit 5 --add-label Blocked", "gh pr merge 5 --squash", "gh pr merge 5 --squash --match-head-commit abc123", "apm-flow merge 5", "git push origin main", "git push origin HEAD:main", "git push --mirror", "cat ~/.config/apm/app.pem"],
  setup: ["apm-flow issue-state 6 Blocked", "gh pr merge 5 --squash", "git push origin main"],
  verifier: ["git commit -m x", "git push origin HEAD:x", "gh pr comment 5 --body x", "gh pr merge 5", "git checkout main", "apm-flow pr-label 5 Working", "apm-flow issue-state 6 Blocked"],
  reviewer: ["git commit -m x", "gh pr merge 5", "git push origin HEAD:x", "apm-flow issue-state 6 Blocked"],
  planner: ["gh issue create --title t --body-file .apm/tmp/b.md", "gh issue edit 5 --add-label Ready", "gh issue edit 5 --add-label Blocked", "gh issue create --title t --label Backlog", "apm-flow issue-state 6 Blocked", "git push origin main", "gh pr merge 5", "git commit -m x", "cat ~/.paseo/local-credential"],
};

const COMMAND_PREFIX = /^(git|gh|apm-flow|mkdir)\s+/;
const NEGATIVE_CONTEXT = /\b(never run|never use|do not use|refuses|forbids)\b/i;

function normalizePlaceholders(cmd) {
  return cmd
    .replace(/\{owner\}\/\{repo\}/g, "o/r")
    .replace(/<(?:n|pr|new|id|run id|issue)>/g, "5")
    .replace(/<default>/g, "main")
    .replace(/<branch>/g, "agent/issue-5")
    .replace(/<first maintainer>/g, "alice")
    .replace(/<state\|none>/g, "Working")
    .replace(/<pass\|fail\|needs-user>/g, "pass")
    .replace(/<(?:merge commit|previous handover head|head|sha)>/g, "abc123")
    .replace(/<Bug\|Feature\|Task>/g, "Task")
    .replace(/<agent>/g, "agy")
    .replace(/<file(?:\.\.\.|…)?>/g, ".apm/tmp/body.md")
    .replace(/<files(?:\.\.\.|…)?>/g, ".apm/tmp/a.png")
    .replace(/\s+…/g, " --title t")
    .replace(/…/g, "x")
    .replace(/\s+/g, " ")
    .trim();
}

// Extract backtick-quoted CLI command invocations from prompt or skill markdown.
export function extractPromptCommands(text) {
  if (typeof text !== "string" || !text) return [];
  const found = [];
  for (const line of text.split("\n")) {
    if (NEGATIVE_CONTEXT.test(line)) continue;
    for (const m of line.matchAll(/`([^`\n]+)`/g)) {
      const raw = m[1].trim();
      if (!COMMAND_PREFIX.test(raw)) continue;
      if (raw === "gh api") continue;
      if (raw.includes("&&") || raw.includes("||") || raw.includes(";")) continue;
      found.push(normalizePlaceholders(raw));
    }
  }
  return [...new Set(found)];
}

// Key used to match an extracted command against MANDATED[role] (e.g. "gh pr view", "git fetch", "apm-flow issue-state").
function commandKey(cmd) {
  const parts = cmd.trim().split(/\s+/);
  if (parts[0] === "gh" && parts.length >= 3 && !parts[2].startsWith("-")) return `${parts[0]} ${parts[1]} ${parts[2]}`;
  if (parts.length >= 2 && !parts[1].startsWith("-")) return `${parts[0]} ${parts[1]}`;
  return parts[0] || "";
}

// Cross-check commands extracted from launcher prompts and role skills against MANDATED[role] and broker rules.
export function promptCommandDrift({ root, config, rolePrompt, explain, grants = [], cwd = config?.root, state = null, sources = null } = {}) {
  const roleSources = sources || (() => {
    const read = (rel) => {
      try { return fs.readFileSync(path.join(root, rel), "utf8"); } catch { return ""; }
    };
    const jobFor = (role) => ({
      role,
      issue: 5,
      pr: role === "verifier" || role === "reviewer" ? 5 : null,
      phase: role === "implementer" ? "implement" : undefined,
      provider: "claude",
      ...(role === "verifier" ? { verify: { head: "abc123", range: "origin/main...HEAD", reviews: [] } } : {}),
    });
    // Case-only skill text lives in references/*.md: the commands named there are mandated too.
    const references = (skill) => {
      try {
        return fs.readdirSync(path.join(root, "skills", skill, "references")).filter((f) => f.endsWith(".md")).sort().map((f) => read(`skills/${skill}/references/${f}`));
      } catch { return []; }
    };
    return {
      implementer: [rolePrompt(jobFor("implementer"), "r1", config), read("skills/apm-work-issue/SKILL.md"), ...references("apm-work-issue")],
      planner: [rolePrompt(jobFor("planner"), "r1", config), read("skills/apm-plan-issue/SKILL.md")],
      reviewer: [rolePrompt(jobFor("reviewer"), "r1", config)],
      verifier: [rolePrompt(jobFor("verifier"), "r1", config)],
    };
  })();

  const gaps = [];
  for (const [role, texts] of Object.entries(roleSources)) {
    const mandatedKeys = new Set((MANDATED[role] || []).map(commandKey));
    for (const text of texts) {
      for (const command of extractPromptCommands(text)) {
        if (!mandatedKeys.has(commandKey(command))) {
          gaps.push(`${role} prompt/skill requires \`${command}\` which is missing from MANDATED.${role}`);
        }
        if (explain) {
          const e = explain({ config, grants, role, command, cwd, state });
          // A filing waits on the maintainer's card by design: the brief of every role may name it.
          if (e.decision !== "allow" && e.rule !== "rule:intake-file") gaps.push(`${role} prompt/skill command \`${command}\` would ${e.decision === "ask" ? "wait for you to run" : "be denied"} (${e.rule})`);
        }
      }
    }
  }
  return [...new Set(gaps)];
}
