// What a permission request asks for and which grant pattern it may leave behind (spec: workflow/spec/permissions.md).
// Pure, like broker.mjs.
import { CLASSIFIERS, apmFlowCommand, classify } from "./broker-classify.mjs";
import { grantCovers } from "./config/store.mjs";
import { cleanHost, fetchPattern, grantDomain, hostIn } from "./fetch-host.mjs";
import { parseCommand } from "./parse-cmd.mjs";
import { OPTION_ROLES } from "./report.mjs";
import { providerFor, toolsFor } from "./providers/index.mjs";

// Whether a grant or "Always allow" may use a glob for this line: only a plain one-command line, never one that
// joins or hides commands.
export const isPlain = (cmd) => {
  const t = parseCommand(cmd);
  return !!t && t.kind === "simple" && !t.hasSubstitution && !t.redirects.length;
};

// What a request asks for: { kind: "command" | "edit" | "read" | "other", subject, command?, path? }. provider: the run's
// provider id; its adapter names the tools it sends (providers/). A provider with no list of its own (opencode, muse, one
// that exists only in a profile, none) is read by the union of every adapter's names.
const FILE_KEYS = ["file_path", "path", "notebook_path", "Path", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchPath", "SearchDirectory"];
// The first value that is neither null nor undefined.
const first = (...values) => values.find((v) => v != null);
const pick = (input, keys) => first(...keys.map((k) => input[k])) ?? null;
// The tool name and the first of its arguments that is set: the subject a grant pattern matches.
const label = (tool, ...values) => `${tool} ${first(...values) ?? ""}`.trim();

// ACP providers (CodeBuddy) send no input: the tool call is in Paseo's `detail` (name `execute`, detail shell, read,
// edit or write).
function fromDetail(detail, rawCommand, rawFile) {
  if (detail.type === "shell" && typeof detail.command === "string" && rawCommand == null) {
    return { kind: "command", command: detail.command.trim(), subject: detail.command.trim() };
  }
  if (["read", "edit", "write"].includes(detail.type) && detail.filePath && !rawFile) {
    const kind = detail.type === "read" ? "read" : "edit";
    return { kind, path: detail.filePath, subject: `${kind === "read" ? "Read" : "Edit"} ${detail.filePath}` };
  }
  return null;
}

// A command in the input of a tool that is not an editor (or is a named shell tool).
function fromCommand(rawCommand, tool, tools) {
  const command = Array.isArray(rawCommand) ? rawCommand.join(" ") : rawCommand;
  if (typeof command !== "string" || !(tools.shell.includes(tool) || !tools.edit.includes(tool))) return null;
  return { kind: "command", command: command.trim(), subject: command.trim() };
}

function fetchOrAgent({ tool, tools, input, detail }) {
  if (tools.fetch.includes(tool)) {
    // `url` (Claude WebFetch) and `Url` (agy read_url_content) name the same thing. A request with both keys set to
    // different values has no URL the broker can trust: the tool may fetch the other one. It has no URL, so it waits.
    const urls = [...new Set([input.url, input.Url].filter((v) => v != null))];
    const ambiguous = urls.length > 1;
    const url = ambiguous ? null : urls[0] ?? null;
    const query = first(input.query, input.Query) ?? null;
    return { kind: "fetch", url, query, ...(ambiguous ? { ambiguous: true } : {}), subject: label(tool, ambiguous ? urls.join(" ") : url, query) };
  }
  const detailAgent = detail.type === "sub_agent";
  if (!detailAgent && !tools.subagent.includes(tool)) return null;
  const fromDetailType = detailAgent ? detail.subAgentType : undefined;
  return {
    kind: "sub_agent",
    subAgentType: first(input.subagent_type, input.type, fromDetailType) ?? null,
    subject: label(tool, input.subagent_type, input.description, fromDetailType),
  };
}

function byTool(args) {
  const { tool, tools, input, file } = args;
  if (tools.edit.includes(tool)) return { kind: "edit", path: file, subject: label(tool, file) };
  if (tools.read.includes(tool)) return { kind: "read", path: file, subject: label(tool, file, input.pattern) };
  return fetchOrAgent(args);
}

// A skill load: `Skill <name>` keeps `Skill` as its first word, so an unlisted skill still waits as needs:tool/Skill.
function byName(tool, input, request) {
  if (tool === "Skill" && typeof input.skill === "string" && input.skill.trim()) return { kind: "skill", name: input.skill.trim(), subject: `Skill ${input.skill.trim()}` };
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(tool) || /^mcp_([a-z0-9-]+)_(.+)$/i.exec(tool);
  if (mcp) return { kind: "mcp", server: mcp[1], tool: mcp[2], input, subject: `mcp ${mcp[1]}/${mcp[2]}` };
  return { kind: "other", subject: `${tool}${request.title ? `: ${request.title}` : ""}` };
}

// Preserve whitespace and wrappers. An argument array has no literal shell line.
export function literalCommand(request, provider) {
  if (normalize(request, provider).kind !== "command") return null;
  const raw = pick(request.input || {}, ["command", "CommandLine"]) ?? request.detail?.command;
  return typeof raw === "string" && raw.trim() ? raw : null;
}

export function normalize(request = {}, provider = null) {
  const tools = toolsFor(provider);
  const tool = String(request.name || "");
  const input = request.input || {};
  if (request.kind && request.kind !== "tool") return { kind: "other", subject: `${request.kind}: ${request.title || tool}` };
  const detail = request.detail || {};
  const rawCommand = pick(input, ["command", "CommandLine"]);
  const file = pick(input, FILE_KEYS);
  return fromDetail(detail, rawCommand, file) ?? fromCommand(rawCommand, tool, tools) ?? byTool({ tool, tools, input, detail, file }) ?? byName(tool, input, request);
}
// Whether a grant covers the request (grants are command globs; an edit or read is matched as "<Tool> <path>"). A glob's
// `*` would span `&&`, `;`, `|` and `$(`, so a command that joins or hides commands is covered only by a grant for
// exactly that command line.
export const covers = (grant, { role, provider }, req) => {
  if (grant.provider && provider && grant.provider !== provider) return false;
  // A `fetch <domain>` grant covers a page fetch by its parsed host (the domain or a subdomain), never by the subject glob.
  const domain = grantDomain(grant.pattern);
  if (domain) {
    const host = req.kind === "fetch" ? cleanHost(req.url) : null;
    return !!host && hostIn(host, domain) && (grant.role === "*" || grant.role === role);
  }
  if (req.kind === "command" && !isPlain(req.command)) return (grant.role === "*" || grant.role === role) && grant.pattern === req.command;
  return grantCovers(grant, role, req.subject);
};
export function requestFromSubject(subject, { provider, rule } = {}) {
  if (!subject || rule === "question" || rule === "report-question") return { kind: "other", subject };
  const [tool] = subject.split(" ");
  const value = subject.slice(tool.length + 1);
  // An unlisted skill waits as needs:tool/Skill, yet the broker covers it as kind `skill`.
  if (tool === "Skill") return { kind: "skill", name: value, subject };
  if (rule?.startsWith("needs:tool")) return { kind: "other", subject };
  const tools = toolsFor(provider);
  if (tool === "mcp") {
    const [server, name] = value.split("/");
    return { kind: "mcp", server, tool: name, subject };
  }
  if (tools.fetch.includes(tool)) {
    // The subject of a fetch holds the URL alone (label() drops the query when a URL is set). A value with whitespace is
    // two different URLs (normalize marks that request ambiguous) or a query with no URL: it has no URL.
    return /\s/.test(value.trim()) ? { kind: "fetch", url: null, ambiguous: true, subject } : { kind: "fetch", url: value, subject };
  }
  if (tools.subagent.includes(tool)) return { kind: "sub_agent", subAgentType: value, subject };
  if (tools.read.includes(tool) || tool === "Read") return { kind: "read", path: value, subject };
  if (tools.edit.includes(tool) || tool === "Edit") return { kind: "edit", path: value, subject };
  if (tool.endsWith(":") || /^(?:other|question|sub_agent|Fetch|mcp)$/.test(subject)) return { kind: "other", subject };
  return { kind: "command", command: subject, subject };
}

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
  // A page fetch leaves `fetch <host>` (a clean https URL), else no pattern: the card offers Deny and Allow once.
  if (req.kind === "fetch" && (req.url || req.ambiguous)) return fetchPattern(req.url);
  if (req.kind !== "command") return req.subject;
  if (tooSpecific(req.command) || !isPlain(req.command)) return null;
  const words = req.command.split(/\s+/);
  if (words.length <= 2) return req.command;
  if (classify(req, {})?.cap === "spawn-agent") return null;
  if (!/^[a-z][\w-]*$/.test(words[1]) || apmFlowCommand(req.command) || CLASSIFIERS.some(([re]) => re.test(req.command))) return null;
  return `${words.slice(0, 2).join(" ")} *`;
}
