#!/usr/bin/env node
// Optional Claude Code PreToolUse hook (installed by `apm-flow hooks install --provider claude`). When the session runs
// with APM_ROLE=overseer, it denies the tools an orchestrator must not use: edits, diffs, and reading agent transcripts
// or run logs. Subagent tool calls (input carries agent_id) are not touched. Spec: workflow/spec/report.md.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ignore } from "../../shared/ignore.mjs";

const WHY = "APM overseer: you orchestrate only. Route by the table in the apm-overseer skill (\"Routing\") using `apm-flow report parse`; any doubt about quality -> dispatch the verifier.";
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
// git with any global options (-C dir, --no-pager), then diff, show, or log -p/--patch.
const DIFF_RE = /\bgh\s+pr\s+diff\b|\bgit(?:\s+(?:-C\s+\S+|--?[\w-]+))*\s+(?:diff|show)\b|\bgit(?:\s+(?:-C\s+\S+|--?[\w-]+))*\s+log\b[^|;&]*\s(?:-p|--patch)\b/;
// Agent transcripts and outputs: Claude Code session files, subagent and background task output, apm-flow run logs.
const TRANSCRIPT_RE = /\.claude\/projects\/\S*\.jsonl|\/subagents\/|\/tasks\/\S*\.output\b|\/apm\/[^\s/]+\/logs\//;

export function decide(input, env = process.env) {
  if (env.APM_ROLE !== "overseer" || input?.agent_id) return null;
  const tool = input?.tool_name;
  const args = input?.tool_input || {};
  if (EDIT_TOOLS.has(tool)) return `${WHY} (${tool} is for implementers.)`;
  if (tool === "Bash" && DIFF_RE.test(args.command || "")) return `${WHY} (Diffs are for the verifier.)`;
  const target = tool === "Bash" ? args.command : args.file_path || args.path || args.notebook_path || "";
  if (["Bash", "Read", "Grep", "Glob"].includes(tool) && TRANSCRIPT_RE.test(String(target || ""))) return `${WHY} (Agent transcripts and logs stay out of your context.)`;
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch (e) {
    ignore("hook input is not JSON: decide on an empty input", e);
  }
  const reason = decide(input);
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
}
