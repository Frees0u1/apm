// Portability scan (dev only): shipped instruction text and the rendered prompt of every role must not name this
// repository's own commands or paths. The check code stays out of package.json `files`, so it never ships.
// Coverage and limits: docs/skill-kit-maintenance.md, section "Portability checks".

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../../workflow/lib/config.mjs";
import { rolePrompt } from "../../workflow/lib/engine/launcher.mjs";
import { supervisorPrompt } from "../../workflow/lib/engine/supervisor-brief.mjs";
import { REPO_ONLY } from "../../workflow/lib/lint.mjs";
import { ROLES } from "../../workflow/lib/report.mjs";
import { draftPrompt } from "../../shared/request.ts";

const REPO = path.join(KIT_ROOT, "..");
const read = (rel) => fs.readFileSync(path.join(REPO, rel), "utf8");
const pkg = JSON.parse(read("package.json"));
const repoConfig = parseConfig(read(".github/apm/config.yml")).config;

// ---- Deny tokens -----------------------------------------------------------------------------------------------

// A glob becomes the literal prefix before its first wildcard: `client/**` -> `client/`, `workflow/lib/broker*.mjs` -> `workflow/lib/broker`.
const literalPrefix = (glob) => glob.slice(0, glob.search(/[*?[{]/) === -1 ? undefined : glob.search(/[*?[{]/));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The deny list: REPO_ONLY plus every `checks` command and every `verification` command and path of the repository config.
export function denyTokens(config) {
  const tokens = [...REPO_ONLY.map(({ re, label }) => ({ re: new RegExp(re.source, "g"), label, token: re.source }))];
  const commands = [...Object.values(config.checks ?? {}), ...(config.verification ?? []).map((v) => v.command)].filter(Boolean);
  for (const command of new Set(commands)) tokens.push({ re: new RegExp(`(?<![\\w./:-])${escape(command)}(?![\\w:-])`, "g"), label: "command", token: command });
  // This repository's own slug, from package.json `repository`: shipped text names it only as the kit's install source.
  const slug = /github\.com[/:]([^/]+\/[^/.]+)/.exec(pkg.repository?.url ?? "")?.[1];
  if (slug) tokens.push({ re: new RegExp(`(?<![\\w./-])${escape(slug)}(?![\\w-])`, "g"), label: "repository", token: slug });
  const paths = new Set((config.verification ?? []).flatMap((v) => v.paths ?? []).map(literalPrefix).filter(Boolean));
  for (const p of paths) tokens.push({ re: new RegExp(`(?<![\\w./-])${escape(p)}`, "g"), label: "path", token: p });
  return tokens;
}

// ---- Exemptions ------------------------------------------------------------------------------------------------

// One rule marks explanatory text: a line that holds `for example`, `for instance` or `e.g.`, and every line inside a
// code fence whose info string starts with `example`. YAML comment lines (`# ...`) are explanatory too. The rule is
// line based, so a leak on the same line as the marker is exempt: keep the marker for real examples only.
const EXAMPLE_LINE = /\b(?:for example|for instance)\b|\be\.g\./i;

export function activeLines(text, { yaml = false } = {}) {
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
    if (example || EXAMPLE_LINE.test(line)) return;
    if (yaml && /^\s*#/.test(line)) return;
    out.push({ n: i + 1, line: yaml ? line.replace(/\s#\s.*$/, "") : line });
  });
  return out;
}

// ---- Allow list ------------------------------------------------------------------------------------------------

// Each entry: { file (a path, or a prompt name), token, reason }. A real leak needs a filed issue; an entry for text
// that is no leak says why. An entry that matches nothing fails the test, so the list cannot go stale.
export const ALLOW = [
  // The kit's own spec ships under workflow/ and states.md is a legitimate source for the lifecycle. Its path is also
  // this repository's state-chart verification path, so the literal match cannot tell the two uses apart.
  // The install source: users install the kit from this repository, so the setup skill must name it.
  { file: "skills/apm-setup/SKILL.md", token: "Frees0u1/apm", reason: "the kit's install source (npm install -g github:<owner>/apm)" },
  // Lines that only `selfReview` turns on (PREFLIGHT_LINES) render in the implementer case above and hold no deny token,
  // so they need no entry. Add one here, with its reason, if such a line ever must name a repository-only token.
  { file: "skills/apm-work-issue/SKILL.md", token: "workflow/spec/states.md", reason: "kit spec file shipped in the package, not an APM-only path" },
  { file: "skills/apm-plan-issue/SKILL.md", token: "workflow/spec/states.md", reason: "kit spec file shipped in the package, not an APM-only path" },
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
        hits.push({ file, line: n, token: m[0].trim(), text: line.trim() });
      }
    }
  }
  return hits;
}

const allowed = (hit, allow) => allow.find((a) => a.file === hit.file && hit.token.includes(a.token));

// The shipped set: the package.json `files` entries that hold instruction text (skills/, agents/, workflow/templates/).
// Each of the three must stay in `files` and on disk, so the set cannot drift without notice. Other entries are code or
// optional plugin files and are not scanned.
const SCANNED = ["skills", "agents", "workflow"];
export function shippedFiles(files = pkg.files) {
  for (const s of SCANNED) if (!files.includes(`${s}/`)) throw new Error(`package.json files no longer lists ${s}/, which this scan reads`);
  const out = [];
  const walk = (dir, accept) => {
    for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel, accept);
      else if (accept(rel)) out.push(rel);
    }
  };
  for (const entry of files) {
    const rel = entry.replace(/\/$/, "");
    if (!SCANNED.includes(rel)) continue;
    if (!fs.existsSync(path.join(REPO, rel))) throw new Error(`package.json files names ${entry}, which does not exist`);
    if (rel === "skills") walk(rel, (f) => f.endsWith(".md"));
    else if (rel === "agents") walk(rel, (f) => f.endsWith(".md"));
    else if (rel === "workflow") walk("workflow/templates", (f) => /\.(ya?ml|md)$/.test(f));
  }
  return out;
}

function scanShipped(files, tokens, allow) {
  const problems = [];
  const used = new Set();
  for (const file of files) {
    const yaml = /\.ya?ml$/.test(file);
    for (const hit of scanText(file, read(file), tokens, { yaml })) {
      const entry = allowed(hit, allow);
      if (entry) used.add(entry);
      else problems.push(`${hit.file}:${hit.line}: ${hit.token} (${hit.text.slice(0, 100)})`);
    }
  }
  return { problems, used };
}

// ---- Rendered prompts ------------------------------------------------------------------------------------------

// The values that come from the config: guidance, every check, every verification entry. Removed before the match.
export function configSpans(config) {
  const spans = [];
  if (typeof config.guidance === "string") spans.push(config.guidance.trim(), ...config.guidance.split("\n").map((l) => l.trim()));
  for (const c of Object.values(config.checks ?? {})) spans.push(c);
  for (const v of config.verification ?? []) spans.push(v.name, v.command, v.artifact, ...(v.paths ?? []));
  return spans.filter((s) => typeof s === "string" && s.trim()).sort((a, b) => b.length - a.length);
}
export const stripSpans = (text, spans) => spans.reduce((t, s) => t.split(s).join(""), text);

const example = parseConfig(read("workflow/templates/apm.example.yml").replace("[octocat]", "[alice]")).config;
// The prompt config carries the repository's own tokens in guidance, checks and verification.
const promptConfig = {
  ...example,
  root: "/repo",
  agentPrefix: true,
  guidance: repoConfig.guidance,
  checks: repoConfig.checks,
  verification: repoConfig.verification,
  selfReview: { enabled: true },
  dispatch: { ...example.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } },
};

// The smallest job that renders for each role (test/workflow-language-rule.test.mjs uses the same shapes).
export const ROLE_CASES = {
  implementer: (config) => rolePrompt({ role: "implementer", issue: 12, pr: null, phase: "implement", provider: "claude", handoverPreflight: true }, "run-1", config),
  verifier: (config) => rolePrompt({ role: "verifier", issue: 12, pr: 30, provider: "claude", verify: { head: "b".repeat(40) } }, "run-1", config),
  planner: (config) => rolePrompt({ role: "planner", issue: 12, provider: "claude" }, "run-1", config),
  reviewer: (config) => rolePrompt({ role: "reviewer", issue: 12, pr: 30, provider: "claude", review: { focus: "x", paths: [], head: "a".repeat(40), slot: 0 } }, "run-1", config),
  // The engine builds no prompt for the setup role: rolePrompt throws, and the setup skill is scanned as a shipped file.
  setup: null,
};
// Entry points outside ROLES that also render a prompt for an agent.
export const EXTRA_CASES = {
  supervisor: (config) => supervisorPrompt({ repo: "acme/widgets", root: "/repo", rules: [], decisions: [], mode: "autopilot", guidance: config.guidance }),
  intake: (config) => draftPrompt({ repo: "acme/widgets", text: "Add dark mode", formats: [], labels: [], intake: { state: "Triage", guidance: "" }, guidance: config.guidance }),
};

// A role with no entry in `cases` is a problem; a null entry is an explicit, commented exclusion.
export function missingRoles(cases, roles = ROLES) {
  return roles.filter((r) => !(r in cases));
}

function scanPrompts(cases, config, tokens, allow) {
  const spans = configSpans(config);
  const problems = [];
  const used = new Set();
  for (const [name, render] of Object.entries(cases)) {
    if (!render) continue;
    const text = stripSpans(render(config), spans);
    for (const hit of scanText(`prompt:${name}`, text, tokens)) {
      const entry = allowed(hit, allow);
      if (entry) used.add(entry);
      else problems.push(`prompt:${name}:${hit.line}: ${hit.token} (${hit.text.slice(0, 100)})`);
    }
  }
  return { problems, used };
}

const tokens = denyTokens(repoConfig);

// ---- Tests on the real tree ------------------------------------------------------------------------------------

test("portability: the deny tokens come from REPO_ONLY and the repository config", () => {
  const names = tokens.map((t) => t.token);
  for (const c of Object.values(repoConfig.checks)) assert.ok(names.includes(c), c);
  for (const v of repoConfig.verification) assert.ok(names.includes(v.command), v.command);
  for (const p of ["client/", "docs/design/", "workflow/lib/engine/", "workflow/lib/broker", "workflow/spec/states.md", "shared/contracts.ts"]) assert.ok(names.includes(p), p);
});

test("portability: shipped files from package.json files have no repository-only command or path", () => {
  const files = shippedFiles();
  assert.ok(files.some((f) => f.startsWith("skills/")) && files.some((f) => f.startsWith("agents/")) && files.some((f) => f.startsWith("workflow/templates/")));
  const { problems } = scanShipped(files, tokens, ALLOW);
  assert.deepEqual(problems, []);
});

test("portability: every rendered role prompt has no repository-only command or path", () => {
  const { problems } = scanPrompts({ ...ROLE_CASES, ...EXTRA_CASES }, promptConfig, tokens, ALLOW);
  assert.deepEqual(problems, []);
});

test("portability: every allow-list entry is used and has a reason", () => {
  const shipped = scanShipped(shippedFiles(), tokens, ALLOW);
  const prompts = scanPrompts({ ...ROLE_CASES, ...EXTRA_CASES }, promptConfig, tokens, ALLOW);
  for (const a of ALLOW) {
    assert.ok(a.reason && a.reason.length > 10, `${a.file} ${a.token}: reason`);
    assert.ok(shipped.used.has(a) || prompts.used.has(a), `${a.file} ${a.token}: matches nothing; remove it`);
  }
});

test("portability: role coverage comes from ROLES, and a role with no case fails", () => {
  assert.deepEqual(missingRoles(ROLE_CASES), []);
  const without = { ...ROLE_CASES };
  delete without.implementer;
  assert.deepEqual(missingRoles(without), ["implementer"]);
  assert.deepEqual(missingRoles(ROLE_CASES, [...ROLES, "newrole"]), ["newrole"]);
});

test("portability: a role with a null case really has no prompt", () => {
  for (const [role, render] of Object.entries(ROLE_CASES)) {
    if (render) continue;
    assert.throws(() => rolePrompt({ role, issue: 1, provider: "claude" }, "run-1", promptConfig), /no report envelope/, role);
  }
});

// ---- Fixtures --------------------------------------------------------------------------------------------------

const dir = path.join(REPO, ".apm", "tmp", `portability-${process.pid}`);
const plant = (rel, text) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return fs.readFileSync(file, "utf8");
};
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("portability: a planted command or path in a skill, an agent and a template is reported", () => {
  const skill = plant("skills/x/SKILL.md", "---\nname: x\n---\nRun `npm run lint:skills` before you push.\n");
  const agent = plant("agents/x.md", "---\nname: x\n---\nRead client/App.tsx first.\n");
  const template = plant("workflow/templates/x.yml", "checks:\n  lint: npm run typecheck\n");
  assert.equal(scanText("skills/x/SKILL.md", skill, tokens).length, 1);
  assert.equal(scanText("agents/x.md", agent, tokens).length, 1);
  assert.equal(scanText("workflow/templates/x.yml", template, tokens, { yaml: true }).length, 1);
  for (const p of ["workflow/lib/engine/launcher.mjs", "shared/contracts.ts", "docs/design/x.html"]) assert.equal(scanText("f", `See ${p} for the rules.`, tokens).length, 1, p);
});

test("portability: a planted token in a rendered role prompt is reported", () => {
  const cases = {
    reviewer: (config) => rolePrompt({ role: "reviewer", issue: 12, pr: 30, provider: "claude", review: { focus: "check client/App.tsx and workflow/lib/engine/x.mjs", paths: [], head: "a".repeat(40), slot: 0 } }, "run-1", config),
  };
  const { problems } = scanPrompts(cases, promptConfig, tokens, []);
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.ok(problems.some((p) => /: client\/App\.tsx \(/.test(p)));
  assert.ok(problems.some((p) => /: workflow\/lib\/engine\/ \(/.test(p)));
});

test("portability: a planted token outside the exempt spans is reported next to exempt ones", () => {
  const text = ["See `client/x` for example.", "```example", "npm run lint", "```", "Run npm run lint now.", "# client/y in a comment"].join("\n");
  const hits = scanText("f", text, tokens, { yaml: true });
  assert.deepEqual(hits.map((h) => h.line), [5]);
  assert.equal(scanText("f", "Run npm run lint now.\n```example\nx\n```\nnpm run lint", tokens).length, 2);
});

test("portability: a guidance value, a verification entry, a commented template example and the install source pass", () => {
  const spans = configSpans(promptConfig);
  const guided = { ...promptConfig, guidance: "Keep client/ code in the repository.\nRun npm run typecheck first.", verification: [{ name: "shots", paths: ["client/**"], command: "npm run screenshots", artifact: "screenshots of client/ views" }] };
  const cases = { implementer: (config) => rolePrompt({ role: "implementer", issue: 12, phase: "implement", provider: "claude" }, "run-1", config) };
  assert.deepEqual(scanPrompts(cases, guided, tokens, []).problems, []);
  assert.ok(stripSpans("a npm run typecheck b", spans).includes("a  b"));
  assert.deepEqual(scanText("workflow/templates/x.yml", "# checks:\n#   lint: npm run lint\nname: ok # e.g. client/\n", tokens, { yaml: true }), []);
  // The install source is a deny token, and only an allow-list entry lets the setup skill name it.
  const install = "Run `npm install -g github:Frees0u1/apm`.";
  const hits = scanText("skills/apm-setup/SKILL.md", install, tokens);
  assert.equal(hits.length, 1);
  assert.ok(allowed(hits[0], ALLOW));
  assert.ok(!allowed({ ...hits[0], file: "skills/other/SKILL.md" }, ALLOW));
});

test("portability: shippedFiles fails when a scanned files entry is gone", () => {
  assert.throws(() => shippedFiles(["skills/", "agents/"]), /no longer lists workflow\//);
});
