import { covers, isPlain, tooSpecific } from "./broker-request.mjs";
import { grantPatternForShape, sanitizeDenialText } from "./denial-shape.mjs";
import { fetchPattern, grantDomain } from "./fetch-host.mjs";
import { PROVIDER_IDS, toolsFor } from "./providers/index.mjs";
import { invariant, withoutWrappers } from "./rules.mjs";

const tools = toolsFor(null);
const blocked = new Set([
  ...PROVIDER_IDS, ...tools.read, ...tools.edit, ...tools.fetch, ...tools.subagent,
  "Read", "Edit", "Write", "Skill", "sub_agent", "question", "other", "shell", "apm-flow",
  "antigravity", "gemini", "sudo", "su", "doas", "pkexec", "env", "command", "exec",
  "time", "timeout", "nice", "nohup", "stdbuf", "xargs", "eval", "npx", "bunx", "uvx",
  "awk", "gawk", "mawk", "osascript", "java", "lua", "php", "tclsh", "Rscript",
].map((name) => name.toLowerCase()));
const runners = new Set(["run", "exec", "x", "dlx"]);
const interpreter = /^(?:[a-z]*sh|fish|pwsh|powershell|cmd|node(?:js)?|deno|bun|python|pypy|perl|ruby|irb|julia)(?:\d+(?:\.\d+)*)?$/i;
const safe = (s) => typeof s === "string" && !tooSpecific(s) && /^[ -~]+$/.test(s) && sanitizeDenialText(s, "") === s;

export function proposalUnit(shape) {
  const [program, arg] = shape.split(" ");
  if (program === "mcp") {
    const [server, tool] = (arg ?? "").split("/");
    return { kind: "mcp", server, tool };
  }
  if (program === "fetch") return { kind: "fetch", url: "https://" + arg };
  return { kind: "command", cmd: shape, words: shape.split(" ") };
}

const programOk = (word) => /^[a-z][\w-]*$/i.test(word ?? "") && !blocked.has(word.toLowerCase()) && !interpreter.test(word);

function commandShape(line, edited) {
  if (!isPlain(line) || !/^[\w./ -]+$/.test(line) || line.includes("..")) return null;
  const words = line.split(/ +/);
  if (!programOk(words[0])) return null;
  if (withoutWrappers(words)[0] !== words[0] || words.some((w) => w.startsWith("/"))) return null;
  let i = 1;
  while (["-C", "--directory", "--project", "--cwd"].includes(words[i])) {
    if (!/^[\w.][\w./-]*$/.test(words[i + 1] ?? "")) return null;
    i += 2;
  }
  if (words[i] && !/^[a-z][\w-]*$/i.test(words[i])) return null;
  if (i > 1 && !words[i]) return null;
  // A runner subcommand starts another program: the shape keeps that program, and it passes the same checks as the first.
  if (runners.has(words[i]?.toLowerCase())) {
    if (!programOk(words[i + 1])) return null;
    i += 1;
  }
  if (edited) return words.join(" ");
  return words.slice(0, i + 1).join(" ");
}

export function proposalShape(subject, role, edited = false) {
  if (!safe(subject) || subject.trim() !== subject) return null;
  let shape;
  let pattern;
  if (subject.startsWith("mcp ")) {
    if (subject.includes("..") || !grantPatternForShape(subject)) return null;
    shape = pattern = subject;
  } else if (subject.startsWith("fetch ") || /^(WebFetch|read_url_content) /.test(subject)) {
    const value = subject.slice(subject.indexOf(" ") + 1);
    if (/\s/.test(value)) return null;
    shape = pattern = grantDomain(subject) ? subject : fetchPattern(value);
  } else {
    shape = commandShape(subject, edited);
    pattern = shape && shape + " *";
  }
  if (!safe(shape) || !safe(pattern) || invariant(proposalUnit(shape), role)) return null;
  if (shape !== subject && !pattern.startsWith("fetch ") && invariant(proposalUnit(subject), role)) return null;
  return { shape, pattern };
}

// An edited pattern stays in the family of the card's shape: it covers the shape, and it keeps the program word, the
// MCP server and tool, or the fetch host of that shape.
export function patternMatchesShape(pattern, role, shape) {
  if (typeof shape !== "string" || !validateProposalPattern(pattern, role)) return false;
  const unit = { ...proposalUnit(shape), subject: shape };
  return covers({ role: "*", pattern }, { role }, unit);
}

export function validateProposalPattern(pattern, role) {
  if (!safe(pattern)) return false;
  const prefix = pattern.replace(/ \*$/, "");
  const proposal = proposalShape(prefix, role, true);
  return Boolean(proposal && (pattern === proposal.shape || pattern === proposal.pattern));
}
