// `apm-flow feedback`: file a bug, feature request or feedback on the kit's own repository, not the one the CLI runs in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const KINDS = {
  bug: "What happened",
  feature: "What you want",
  feedback: "Feedback",
};

// The native issue type each kind asks for. A repository that requires types (issueTypes) would otherwise fail its
// labels check on every issue filed here; feedback has no natural type and is typed in triage.
export const KIND_TYPES = { bug: "Bug", feature: "Feature" };

// Feedback lands where a maintainer must decide first (states.md: issue forms file into Triage). GitHub silently
// drops labels from people without push access, so the issue may arrive without one; the maintainer triages it.
export const FEEDBACK_LABELS = ["Triage"];

const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

// owner/repo of the kit: APM_FEEDBACK_REPO (forks, tests), else package.json `repository`.
export function kitRepo(pkg, env = process.env) {
  if (env.APM_FEEDBACK_REPO) {
    if (!SLUG_RE.test(env.APM_FEEDBACK_REPO)) throw new Error(`APM_FEEDBACK_REPO must be owner/repo, got "${env.APM_FEEDBACK_REPO}"`);
    return env.APM_FEEDBACK_REPO;
  }
  const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const m = /^(?:github:)?([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url) || /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) throw new Error("The kit's repository is unknown: set `repository` in its package.json, or APM_FEEDBACK_REPO=owner/repo.");
  return m[1];
}

// Versions only: never the repository, paths or user names of the machine it runs on.
export function environment(version) {
  return [`apm-flow ${version}`, `Node ${process.version}`, `${os.type()} ${os.release()} ${os.arch()}`];
}

// The issue to file. env: the lines from environment(), or null to leave them out.
export function feedbackIssue({ kind, title, text, env }) {
  if (!Object.hasOwn(KINDS, kind ?? "")) throw new Error(`kind is one of ${Object.keys(KINDS).join(", ")}`);
  const t = (title || "").trim();
  const body = (text || "").trim();
  if (!t) throw new Error("--title is required");
  if (!body) throw new Error("say what happened or what you want: text after the title, or --body-file <path|->");
  const parts = [`### ${KINDS[kind]}`, body];
  if (env?.length) parts.push("### Environment", env.map((l) => `- ${l}`).join("\n"));
  parts.push(`<sub>Filed with \`apm-flow feedback ${kind}\`.</sub>`);
  return { title: t, body: parts.join("\n\n"), labels: FEEDBACK_LABELS, type: KIND_TYPES[kind] ?? null };
}

export function formatPreview(repo, issue) {
  return `repository: ${repo}\ntitle: ${issue.title}\nlabels: ${issue.labels.join(", ")}${issue.type ? `\ntype: ${issue.type}` : ""}\n\n${issue.body}`;
}

// Files the issue with the signed-in gh and returns its URL. REST rather than `gh issue create`, so a label the
// filer may not set is dropped instead of failing the call. A repository without that issue type (or a filer who may
// not set it) rejects the type with HTTP 422, so only that failure is retried once without it; any other failure is
// final, because the first call may have filed the issue already.
export function fileFeedback(repo, issue, run = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()) {
  const args = (type) => {
    const a = ["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=${issue.title}`, "-f", `body=${issue.body}`];
    for (const l of issue.labels) a.push("-f", `labels[]=${l}`);
    if (type) a.push("-f", `type=${type}`);
    return [...a, "--jq", ".html_url"];
  };
  if (!issue.type) return run(args(null));
  try {
    return run(args(issue.type));
  } catch (e) {
    if (!/HTTP 422/.test(String(e.stderr || e.message))) throw e;
    return run(args(null));
  }
}

export function readPackage(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
}
