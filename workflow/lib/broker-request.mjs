// What a permission request asks for and which grant pattern it may leave behind (spec: workflow/spec/permissions.md).
// Pure, like broker.mjs.
import { CLASSIFIERS, apmFlowCommand, classify } from "./broker-classify.mjs";
import { grantCovers } from "./config/store.mjs";
import { parseCommand } from "./parse-cmd.mjs";
import { OPTION_ROLES } from "./report.mjs";
import { providerFor, toolsFor } from "./providers/index.mjs";

// Whether a grant or "Always allow" may use a glob for this line: only a plain one-command line, never one that
// joins or hides commands.
const isPlain = (cmd) => {
  const t = parseCommand(cmd);
  return !!t && t.kind === "simple" && !t.hasSubstitution && !t.redirects.length;
};

// What a request asks for: { kind: "command" | "edit" | "read" | "other", subject, command?, path? }. provider: the run's
// provider id; its adapter names the tools it sends (providers/). A provider with no list of its own (opencode, muse, one
// that exists only in a profile, none) is read by the union of every adapter's names.
export function normalize(request = {}, provider = null) {
  const tools = toolsFor(provider);
  const tool = String(request.name || "");
  const input = request.input || {};
  if (request.kind && request.kind !== "tool") return { kind: "other", subject: `${request.kind}: ${request.title || tool}` };
  // ACP providers (CodeBuddy) send no input: the tool call is in Paseo's `detail` (name `execute`, detail shell, read,
  // edit or write).
  const detail = request.detail || {};
  const rawCommand = input.command ?? input.CommandLine;
  const rawFile = input.file_path ?? input.path ?? input.notebook_path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? input.DirectoryPath ?? input.SearchPath ?? input.SearchDirectory ?? null;
  if (detail.type === "shell" && typeof detail.command === "string" && rawCommand == null) return { kind: "command", command: detail.command.trim(), subject: detail.command.trim() };
  if (["read", "edit", "write"].includes(detail.type) && detail.filePath && !rawFile) {
    const kind = detail.type === "read" ? "read" : "edit";
    return { kind, path: detail.filePath, subject: `${kind === "read" ? "Read" : "Edit"} ${detail.filePath}` };
  }
  const command = typeof rawCommand === "string" ? rawCommand : Array.isArray(rawCommand) ? rawCommand.join(" ") : null;
  if (command != null && (tools.shell.includes(tool) || !tools.edit.includes(tool))) return { kind: "command", command: command.trim(), subject: command.trim() };
  const file = rawFile;
  if (tools.edit.includes(tool)) return { kind: "edit", path: file, subject: `${tool} ${file ?? ""}`.trim() };
  if (tools.read.includes(tool)) return { kind: "read", path: file, subject: `${tool} ${file ?? input.pattern ?? ""}`.trim() };
  const url = input.url ?? input.Url ?? null;
  const query = input.query ?? input.Query ?? null;
  if (tools.fetch.includes(tool)) return { kind: "fetch", url, query, subject: `${tool} ${url ?? query ?? ""}`.trim() };
  if (detail.type === "sub_agent") return { kind: "sub_agent", subAgentType: input.subagent_type ?? input.type ?? detail.subAgentType ?? null, subject: `${tool} ${input.subagent_type ?? input.description ?? detail.subAgentType ?? ""}`.trim() };
  if (tools.subagent.includes(tool)) return { kind: "sub_agent", subAgentType: input.subagent_type ?? input.type ?? null, subject: `${tool} ${input.subagent_type ?? input.description ?? ""}`.trim() };
  // A skill load: `Skill <name>` keeps `Skill` as its first word, so an unlisted skill still waits as needs:tool/Skill.
  if (tool === "Skill" && typeof input.skill === "string" && input.skill.trim()) return { kind: "skill", name: input.skill.trim(), subject: `Skill ${input.skill.trim()}` };
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(tool) || /^mcp_([a-z0-9-]+)_(.+)$/i.exec(tool);
  if (mcp) return { kind: "mcp", server: mcp[1], tool: mcp[2], input, subject: `mcp ${mcp[1]}/${mcp[2]}` };
  return { kind: "other", subject: `${tool}${request.title ? `: ${request.title}` : ""}` };
}
// Whether a grant covers the request (grants are command globs; an edit or read is matched as "<Tool> <path>"). A glob's
// `*` would span `&&`, `;`, `|` and `$(`, so a command that joins or hides commands is covered only by a grant for
// exactly that command line.
export const covers = (grant, { role, provider }, req) => {
  if (grant.provider && provider && grant.provider !== provider) return false;
  if (req.kind === "command" && !isPlain(req.command)) return (grant.role === "*" || grant.role === role) && grant.pattern === req.command;
  return grantCovers(grant, role, req.subject);
};
export const isNativeQuestion = (request) => request?.kind === "question" || request?.name === "AskUserQuestion" || request?.toolName === "AskUserQuestion";
export function reportQuestion(run, request) {
  return OPTION_ROLES.includes(run.role) &&
    providerFor(run.provider?.split(":")[0])?.asyncQuestion?.(request) === true;
}
// The grant pattern "Always allow" proposes for a request: the command's first two words and a wildcard (`npm view *`)
// only for a command the broker cannot classify whose second word is a sub-command; any other command (one with an
// option or path as its second word, one that joins commands, one with a known capability such as `git push`) and
// an edit or read record their exact subject. The maintainer may pass another pattern.
// A command that is multi-line or longer than this is a script, not a pattern worth remembering: "Always allow" does not
// record it (the answer is "once"), instead of a one-off grant that never matches again.
export const MAX_GRANT_PATTERN = 160;
export const tooSpecific = (command) => /\n/.test(command) || command.length > MAX_GRANT_PATTERN;
// A literal command line longer than two words (`grep -n "x" a.ts`, `git push origin agent/issue-1`, `a && b`) never comes
// back verbatim, so its grant would never match again: it has no pattern either, and "Always allow" is answered once.
export function patternFor(request, provider = null) {
  if (isNativeQuestion(request)) return null;
  const req = normalize(request, provider);
  if (req.kind !== "command") return req.subject;
  if (tooSpecific(req.command) || !isPlain(req.command)) return null;
  const words = req.command.split(/\s+/);
  if (words.length <= 2) return req.command;
  if (classify(req, {})?.cap === "spawn-agent") return null;
  if (!/^[a-z][\w-]*$/.test(words[1]) || apmFlowCommand(req.command) || CLASSIFIERS.some(([re]) => re.test(req.command))) return null;
  return `${words.slice(0, 2).join(" ")} *`;
}
