// Helpers of the portability scans (dev only): the deny tokens, the exemptions, the allow list, the text scanner and the
// prompt cases. portability.test.mjs scans this repository; portability-scenarios.test.mjs runs the same scan against
// the config of unrelated stacks. No path in package.json `files` holds this module, so it never ships.
// Coverage and limits: docs/skill-kit-maintenance.md, section "Portability checks".

import fs from "node:fs";
import path from "node:path";
import { KIT_ROOT, parseConfig } from "../../workflow/lib/config.mjs";
import { rolePrompt } from "../../workflow/lib/engine/launcher.mjs";
import { supervisorPrompt } from "../../workflow/lib/engine/supervisor-brief.mjs";
import { REPO_ONLY } from "../../workflow/lib/lint.mjs";
import { draftPrompt } from "../../shared/request.ts";

export const REPO = path.join(KIT_ROOT, "..");
export const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
export const pkg = JSON.parse(read("package.json"));
export const repoConfig = parseConfig(read(".github/apm/config.yml")).config;

// ---- Deny tokens -----------------------------------------------------------------------------------------------

// A glob becomes the literal prefix before its first wildcard: `client/**` -> `client/`, `workflow/lib/broker*.mjs` -> `workflow/lib/broker`.
const literalPrefix = (glob) => glob.slice(0, glob.search(/[*?[{]/) === -1 ? undefined : glob.search(/[*?[{]/));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The deny list: REPO_ONLY plus every `checks` command and every `verification` command and path of the repository config.
function denyTokens(config) {
  const tokens = [...REPO_ONLY.map(({ re, label }) => ({ re: new RegExp(re.source, "g"), label, token: re.source }))];
  const commands = [...Object.values(config.checks ?? {}), ...(config.verification ?? []).map((v) => v.command)].filter(Boolean);
  for (const command of new Set(commands)) tokens.push({ re: new RegExp(`(?<![\\w./:-])${escape(command)}(?![\\w:-])`, "g"), label: "command", token: command });
  // This repository's own slug, from package.json `repository`: shipped text names it only as the kit's install source.
  const slug = /github\.com[/:]([^/]+\/[^/.]+)/.exec(pkg.repository?.url ?? "")?.[1];
  if (slug) tokens.push({ re: new RegExp(`(?<![\\w./-])${escape(slug)}(?![\\w-])`, "g"), label: "repository", token: slug });
  // The variable that keeps this repository's renderer build. Shipped text must not tell agents to set it.
  tokens.push({ re: /(?<![\w-])APM_KEEP_BUILD(?![\w-])/g, label: "variable", token: "APM_KEEP_BUILD" });
  const paths = new Set((config.verification ?? []).flatMap((v) => v.paths ?? []).map(literalPrefix).filter(Boolean));
  for (const p of paths) tokens.push({ re: new RegExp(`(?<![\\w./-])${escape(p)}`, "g"), label: "path", token: p });
  return tokens;
}

// ---- Exemptions ------------------------------------------------------------------------------------------------

// One rule marks explanatory text: from `for example`, `for instance` or `e.g.` to the end of that sentence, and every
// line inside a code fence whose info string starts with `example`. YAML comment lines (`# ...`) are explanatory too.
// Skill paragraphs are single long lines, so the exemption stops early: the text before the marker and the later
// sentences stay scanned. The span ends at the first of: `.`, `;`, `:`, `!` or `?` followed by white space or the end of
// the line; the `)` that closes a `(` opened before the marker (the `)` is part of the span); the end of the line.
const EXAMPLE_MARKER = /(?:\b[Ff]or (?:example|instance)\b|\be\.g\.)[,:]?/g;

function stripExamples(line) {
  let out = "";
  let from = 0;
  for (const m of line.matchAll(EXAMPLE_MARKER)) {
    if (m.index < from) continue;
    const before = line.slice(0, m.index);
    const base = Math.max(0, (before.match(/\(/g) ?? []).length - (before.match(/\)/g) ?? []).length);
    let depth = base;
    let end = line.length;
    for (let i = m.index + m[0].length; i < line.length; i++) {
      const c = line[i];
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth < base) { end = i + 1; break; }
      } else if (/[.;:!?]/.test(c) && depth <= base && (i + 1 === line.length || /\s/.test(line[i + 1]))) { end = i; break; }
    }
    out += line.slice(from, m.index);
    from = end;
  }
  return out + line.slice(from);
}

function activeLines(text, { yaml = false } = {}) {
  const out = [];
  let example = false;
  let fence = null;
  text.split("\n").forEach((line, i) => {
    const open = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line);
    if (open && !fence) {
      fence = open[1][0];
      example = /^example/i.test(open[2]);
      return;
    }
    if (open && fence && open[1][0] === fence && !open[2]) {
      fence = null;
      example = false;
      return;
    }
    if (example) return;
    if (yaml && /^\s*#/.test(line)) return;
    out.push({ n: i + 1, line: stripExamples(yaml ? line.replace(/\s#\s.*$/, "") : line) });
  });
  return out;
}

// ---- Allow list ------------------------------------------------------------------------------------------------

// Each entry: { file (a path, or a prompt name), token, when (optional pattern for the text next to the match), reason }. A real leak needs a filed issue; an entry for text
// that is no leak says why. An entry that matches nothing fails the test, so the list cannot go stale.
// Lines that only `selfReview` turns on (PREFLIGHT_LINES) render in the implementer cases below and hold no deny token,
// so they need no entry. Add one here, with its reason, if such a line ever must name a repository-only token.
export const ALLOW = [
  // The install source: users install the kit from this repository, so the setup skill must name it.
  { file: "skills/apm-setup/SKILL.md", token: "Frees0u1/apm", reason: "the kit's install source (npm install -g github:<owner>/apm)" },
  // The kit's own spec ships under workflow/ and states.md is a legitimate source for the lifecycle. Its path is also
  // this repository's state-chart verification path, so the literal match cannot tell the two uses apart.
  { file: "skills/apm-work-issue/SKILL.md", token: "workflow/spec/states.md", reason: "kit spec file shipped in the package, not an APM-only path" },
  { file: "skills/apm-plan-issue/SKILL.md", token: "workflow/spec/states.md", reason: "kit spec file shipped in the package, not an APM-only path" },
  // Spec files that name a command or variable of this repository. Each entry is one file and one token. None of them
  // tells an agent to run or set it: design-review.md has no entry, because its instructions must stay portable.
  { file: "workflow/spec/permissions.md", token: "APM_KEEP_BUILD", when: /\(but `APM_KEEP_BUILD`\)/, reason: "lists the variable that the broker reads as data (workflow/lib/broker-vars.mjs); it does not tell agents to set it" },
  { file: "workflow/spec/permissions.md", token: "npm run screenshots", reason: "describes the broker rule for the reviewed screenshot script; agents run their own configured command" },
  { file: "workflow/spec/permissions.md", token: "npm run policy-diff", reason: "names the command of this repository's policy-diff verification entry as the example of a required artifact" },
  { file: "workflow/spec/permissions.md", token: "npm run lint", reason: "example of a command in a tested provider behavior note, not an instruction" },
  { file: "workflow/spec/supervisor.md", token: "npm run screenshots", reason: "describes the broker rule for the reviewed screenshot script; agents run their own configured command" },
  { file: "workflow/spec/engine.md", token: "npm run screenshots", reason: "example of a verification command in the browser-plan gate; the gate reads the command from config" },
  { file: "workflow/spec/config.md", token: "npm run screenshots", reason: "example value of a verification entry in the config reference" },
  { file: "workflow/spec/config.md", token: "npm run typecheck", reason: "example value of a checks entry in the config reference" },
  { file: "workflow/spec/states.md", token: "npm run state-chart", reason: "names the command of this repository's state-chart verification entry in the diagram note" },
];

// ---- Scanner ---------------------------------------------------------------------------------------------------

// Scans active lines of one text; returns [{ file, line, token, text }].
export function scanText(file, text, tokens, opts) {
  const hits = [];
  for (const { n, line } of activeLines(text, opts)) {
    const seen = new Set();
    for (const { re } of tokens) {
      for (const m of line.matchAll(new RegExp(re.source, "g"))) {
        // Two tokens can match the same place (a path in REPO_ONLY and in a verification entry): report it once.
        if (seen.has(m.index)) continue;
        seen.add(m.index);
        // `around` is the text next to the match, so an allow entry can name the wording that justifies it.
        hits.push({ file, line: n, token: m[0].trim(), text: line.trim(), around: line.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20) });
      }
    }
  }
  return hits;
}

// An entry with `when` also needs that pattern in the 20 characters on each side of the match.
export const allowed = (hit, allow) => allow.find((a) => a.file === hit.file && hit.token.includes(a.token) && (!a.when || a.when.test(hit.around ?? hit.text)));

// ---- Rendered prompts ------------------------------------------------------------------------------------------

// The values that come from the config (guidance, every check, every verification entry) are replaced with neutral
// placeholders before a prompt renders. The scan then removes nothing from the rendered text: a hardcoded command in
// the engine's own lines is found even when the config holds the same command.
export function neutralize(config) {
  return {
    ...config,
    guidance: config.guidance === undefined ? undefined : "CONFIG_GUIDANCE",
    checks: Object.fromEntries(Object.keys(config.checks ?? {}).map((k, i) => [k, `CONFIG_CHECK_${i + 1}`])),
    verification: (config.verification ?? []).map((v, i) => ({ ...v, name: `config-verification-${i + 1}`, paths: (v.paths ?? []).map((_, j) => `CONFIG_PATH_${i + 1}_${j + 1}`), command: `CONFIG_COMMAND_${i + 1}`, artifact: `CONFIG_ARTIFACT_${i + 1}` })),
  };
}

const example = parseConfig(read("workflow/templates/apm.example.yml").replace("[octocat]", "[alice]")).config;
// The fields that every prompt case needs on top of a resolved config.
export const withPromptDefaults = (config) => ({
  ...config,
  root: "/repo",
  agentPrefix: true,
  selfReview: { enabled: true },
  skillPreflight: true,
  permissions: { loopbackPorts: [8123] },
  dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } },
});
// The prompt config of this repository carries its own tokens in guidance, checks and verification.
export const promptConfig = withPromptDefaults({ ...example, guidance: repoConfig.guidance, checks: repoConfig.checks, verification: repoConfig.verification });

export const H = "b".repeat(40);
export const run = (job, config) => rolePrompt({ provider: "claude", ...job }, "run-1", config);
// Each role renders in every variant that adds hardcoded lines: all optional branches on, then the branches that
// switch lines off or on the other way. A list per role, so a leak in a conditional line is found too.
export const ROLE_CASES = {
  implementer: [
    // implement turn: skill hints, a kit version change, an open question, a browser plan on a Codex provider, the preflight (with the skills line), a loopback port
    (config) => run({ role: "implementer", issue: 12, pr: null, phase: "implement", provider: "codex", browser: true, handoverPreflight: true, turn: { kind: "implement", head: null, events: [{ source: "engine", text: "Implement issue #12." }] }, skillHints: { design: "design-skill", docs: { en: "writing-skill" } }, kitVersionChange: { from: "1.0.0", to: "1.0.1" }, openAsks: [{ id: "d-1", role: "verifier", head: H, question: "q?" }] }, config),
    // review-fix turn: the reviewer-findings preflight and the revise phase
    (config) => run({ role: "implementer", issue: 12, pr: 30, phase: "revise", handoverPreflight: true, turn: { kind: "review-fix", head: H, previousHandoverHead: H, events: [{ kind: "review-fix", source: "reviewer", head: H, text: "finding" }, { source: "maintainer", relayed: true, relayedBy: "the supervisor", text: "do x" }] } }, config),
    (config) => run({ role: "implementer", issue: 12, pr: null, phase: "implement", stablePromptPrefix: true }, config),
  ],
  verifier: [
    // engine facts: range, reviewers, skills with reasons, answered decisions, open questions
    (config) => run({ role: "verifier", issue: 12, pr: 30, verify: { head: H, range: { current: H, previous: "c".repeat(40) }, reviews: { planned: 2, returned: 1, skipped: 1, missing: 1, head: H }, skills: { required: ["a"], loaded: [], missing: ["a"], reasons: { a: "why" } }, decisions: [{ id: "d-2", by: "m", pr: 30, head: H, role: "verifier", question: "q", option: "A", note: "n" }], asks: [{ id: "d-3", role: "implementer", head: H, question: "q?" }] } }, config),
    (config) => run({ role: "verifier", issue: 12, pr: 30, verify: { head: H, range: {}, reviews: { planned: 0 }, skills: { unavailable: true } } }, { ...config, selfReview: { enabled: false } }),
    (config) => run({ role: "verifier", issue: 12, pr: 30 }, config),
  ],
  planner: [
    (config) => run({ role: "planner", issue: 12, issueType: "Bug", provider: "codex" }, config),
    (config) => run({ role: "planner", issue: 12 }, config),
  ],
  reviewer: [
    (config) => run({ role: "reviewer", issue: 12, pr: 30, review: { focus: "x", paths: ["a.txt"], head: "a".repeat(40), slot: 0 } }, config),
    (config) => run({ role: "reviewer", issue: 12, pr: 30 }, config),
  ],
  // The follow-up role is not in ROLES, but taskLines renders a brief for it.
  "follow-up": [
    (config) => run({ role: "follow-up", followUp: "fu-1", followUpRecord: { title: "t", question: "q", subject: 5, hints: ["h"], reports: [{ at: "2026-01-01", status: "ok", summary: "s", needsYou: [{ reason: "r" }], action: "a" }] } }, config),
    (config) => run({ role: "follow-up", followUp: "fu-1" }, config),
  ],
  // The engine builds no prompt for the setup role: rolePrompt throws, and the setup skill is scanned as a shipped file.
  setup: null,
};
// Entry points outside the roles that also render a prompt for an agent: the supervisor in each mode, and the intake draft.
const decision = { id: "d-9", kind: "ask", question: "q?", options: [{ id: "A", label: "a", effect: "e" }], ref: { issue: 12 }, context: { role: "verifier" } };
export const supervisor = (mode, authorized, more = {}) => (config) => supervisorPrompt({ repo: "acme/widgets", root: "/repo", rules: [{ id: "r-1", text: "t" }], decisions: [decision], mode, authorized, guidance: config.guidance, pause: { hard: true, at: "t", by: "m" }, facts: [{ key: "k", text: "f" }], events: ["[e-1] x"], ...more });
export const EXTRA_CASES = {
  supervisor: [supervisor("autopilot", true), supervisor("autopilot", false), supervisor("copilot", true), supervisor("autopilot", true, { pause: null, facts: null, rules: [], decisions: [], events: [] })],
  intake: [(config) => draftPrompt({ repo: "acme/widgets", text: "Add dark mode", formats: [], labels: [], intake: { state: "Triage", guidance: "" }, guidance: config.guidance, images: 1 })],
};

// Renders every case; the config is neutralized unless `neutral` is false (the real prompt text of a config).
export const renderCases = (cases, config, { neutral = true } = {}) => Object.values(cases).flat().filter(Boolean).map((render) => render(neutral ? neutralize(config) : config));

// Renders every case with the neutralized config and scans the text as it is.
export function scanPrompts(cases, config, tokens, allow) {
  const neutral = neutralize(config);
  const problems = [];
  const used = new Set();
  for (const [name, renders] of Object.entries(cases)) {
    [renders ?? []].flat().forEach((render, i) => {
      for (const hit of scanText(`prompt:${name}#${i + 1}`, render(neutral), tokens)) {
        const entry = allowed(hit, allow);
        if (entry) used.add(entry);
        else problems.push(`${hit.file}:${hit.line}: ${hit.token} (${hit.text.slice(0, 100)})`);
      }
    });
  }
  return { problems, used };
}

export const tokens = denyTokens(repoConfig);
