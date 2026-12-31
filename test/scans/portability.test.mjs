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
function denyTokens(config) {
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

// Each entry: { file (a path, or a prompt name), token, reason }. A real leak needs a filed issue; an entry for text
// that is no leak says why. An entry that matches nothing fails the test, so the list cannot go stale.
const ALLOW = [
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
function scanText(file, text, tokens, opts) {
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
function shippedFiles(files = pkg.files) {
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

// The values that come from the config (guidance, every check, every verification entry) are replaced with neutral
// placeholders before a prompt renders. The scan then removes nothing from the rendered text: a hardcoded command in
// the engine's own lines is found even when the config holds the same command.
function neutralize(config) {
  return {
    ...config,
    guidance: config.guidance === undefined ? undefined : "CONFIG_GUIDANCE",
    checks: Object.fromEntries(Object.keys(config.checks ?? {}).map((k, i) => [k, `CONFIG_CHECK_${i + 1}`])),
    verification: (config.verification ?? []).map((v, i) => ({ ...v, name: `config-verification-${i + 1}`, paths: (v.paths ?? []).map((_, j) => `CONFIG_PATH_${i + 1}_${j + 1}`), command: `CONFIG_COMMAND_${i + 1}`, artifact: `CONFIG_ARTIFACT_${i + 1}` })),
  };
}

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
  skillPreflight: true,
  permissions: { loopbackPorts: [8123] },
  dispatch: { ...example.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } },
};

const H = "b".repeat(40);
const run = (job, config) => rolePrompt({ provider: "claude", ...job }, "run-1", config);
// Each role renders in every variant that adds hardcoded lines: all optional branches on, then the branches that
// switch lines off or on the other way. A list per role, so a leak in a conditional line is found too.
const ROLE_CASES = {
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
const supervisor = (mode, authorized, more = {}) => (config) => supervisorPrompt({ repo: "acme/widgets", root: "/repo", rules: [{ id: "r-1", text: "t" }], decisions: [decision], mode, authorized, guidance: config.guidance, pause: { hard: true, at: "t", by: "m" }, facts: [{ key: "k", text: "f" }], events: ["[e-1] x"], ...more });
const EXTRA_CASES = {
  supervisor: [supervisor("autopilot", true), supervisor("autopilot", false), supervisor("copilot", true), supervisor("autopilot", true, { pause: null, facts: null, rules: [], decisions: [], events: [] })],
  intake: [(config) => draftPrompt({ repo: "acme/widgets", text: "Add dark mode", formats: [], labels: [], intake: { state: "Triage", guidance: "" }, guidance: config.guidance, images: 1 })],
};

// The roles that need a case: ROLES, plus every role that taskLines in launcher.mjs renders a brief for.
const renderedRoles = () => {
  const source = read("workflow/lib/engine/launcher.mjs");
  const body = source.slice(source.indexOf("function taskLines"), source.indexOf("// The loopback line"));
  return [...new Set([...ROLES, ...[...body.matchAll(/^\s{4}case "([a-z-]+)":/gm)].map((m) => m[1])])];
};
// A role with no entry in `cases` is a problem; a null entry is an explicit, commented exclusion.
function missingRoles(cases, roles = renderedRoles()) {
  return roles.filter((r) => !(r in cases));
}

// Renders every case with the neutralized config and scans the text as it is.
function scanPrompts(cases, config, tokens, allow) {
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

test("portability: role coverage comes from ROLES and taskLines, and a role with no case fails", () => {
  assert.deepEqual(missingRoles(ROLE_CASES), []);
  assert.ok(renderedRoles().includes("follow-up") && ROLES.every((r) => renderedRoles().includes(r)));
  const without = { ...ROLE_CASES };
  delete without.implementer;
  delete without["follow-up"];
  assert.deepEqual(missingRoles(without), ["implementer", "follow-up"]);
  assert.deepEqual(missingRoles(ROLE_CASES, [...ROLES, "newrole"]), ["newrole"]);
});

test("portability: a role with a null case really has no prompt", () => {
  for (const [role, renders] of Object.entries(ROLE_CASES)) {
    if (renders) continue;
    assert.throws(() => rolePrompt({ role, issue: 1, provider: "claude" }, "run-1", promptConfig), /no report envelope/, role);
  }
});

test("portability: each optional branch of the prompts renders in some case", () => {
  const all = Object.values({ ...ROLE_CASES, ...EXTRA_CASES }).flat().filter(Boolean).map((render) => render(neutralize(promptConfig))).join("\n");
  for (const line of [/handover preflight|apm-flow skills check/i, /relayed by/, /The kit version changed/, /Open maintainer questions/, /sandbox_permissions/, /loopback port/, /Load each skill by name/, /Bug issue/, /bare JSON report/, /Self-review is disabled/, /Answered maintainer decisions/, /copilot/, /no autopilot rights/, /Engine state: off/]) assert.match(all, line);
});

// ---- Fixtures --------------------------------------------------------------------------------------------------

test("portability: a planted command or path in a skill, an agent and a template is reported", () => {
  const skill = "---\nname: x\n---\nRun `npm run lint:skills` before you push.\n";
  const agent = "---\nname: x\n---\nRead client/App.tsx first.\n";
  const template = "checks:\n  lint: npm run typecheck\n";
  assert.equal(scanText("skills/x/SKILL.md", skill, tokens).length, 1);
  assert.equal(scanText("agents/x.md", agent, tokens).length, 1);
  assert.equal(scanText("workflow/templates/x.yml", template, tokens, { yaml: true }).length, 1);
  for (const p of ["workflow/lib/engine/launcher.mjs", "shared/contracts.ts", "docs/design/x.html"]) assert.equal(scanText("f", `See ${p} for the rules.`, tokens).length, 1, p);
});

test("portability: a planted token in a rendered role prompt is reported, a config command too", () => {
  const cases = {
    reviewer: (config) => run({ role: "reviewer", issue: 12, pr: 30, review: { focus: "check client/App.tsx and workflow/lib/engine/x.mjs, then run npm run typecheck", paths: [], head: H, slot: 0 } }, config),
  };
  const { problems } = scanPrompts(cases, promptConfig, tokens, []);
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.ok(problems.some((p) => /: client\/App\.tsx \(/.test(p)));
  assert.ok(problems.some((p) => /: workflow\/lib\/engine\/ \(/.test(p)));
  assert.ok(problems.some((p) => /: npm run typecheck \(/.test(p)));
});

test("portability: a planted token in a conditional line of a prompt is reported", () => {
  // The text reaches the implementer prompt through a review-fix turn event, a branch the first case does not take.
  const cases = { implementer: [(config) => run({ role: "implementer", issue: 12, pr: 30, phase: "revise", turn: { kind: "review-fix", head: H, events: [{ source: "reviewer", text: "run npm run lint:skills" }] } }, config)] };
  assert.equal(scanPrompts(cases, promptConfig, tokens, []).problems.length, 1);
  const supervisorLeak = { supervisor: [supervisor("copilot", true, { events: ["[e-1] see client/App.tsx"] })] };
  assert.equal(scanPrompts(supervisorLeak, promptConfig, tokens, []).problems.length, 1);
});

test("portability: a planted token outside the exempt spans is reported next to exempt ones", () => {
  const text = ["Pick a view (for example client/x). Then edit client/z.", "```example", "npm run lint", "```", "Run npm run lint now.", "# client/y in a comment"].join("\n");
  const hits = scanText("f", text, tokens, { yaml: true });
  assert.deepEqual(hits.map((h) => `${h.line}:${h.token}`), ["1:client/z.", "5:npm run lint"]);
  assert.equal(scanText("f", "Run npm run lint now.\n```example\nx\n```\nnpm run lint", tokens).length, 2);
});

test("portability: the example exemption ends at the sentence end in every form", () => {
  const leak = "npm run lint";
  const forms = [
    `(for example docs/x.) Run ${leak}.`,
    `for example a view. \`${leak}\` must pass.`,
    `e.g. a view; run ${leak}.`,
    `Use it (e.g. a view). run ${leak}.`,
    `For instance: a view! ${leak} too.`,
    `Do you mean e.g. a view? ${leak} may help.`,
  ];
  for (const form of forms) assert.equal(scanText("f", form, tokens).length, 1, form);
  // Inside the example the token stays exempt, also next to a path with a dot.
  assert.equal(scanText("f", `Pick one (for example docs/design/x.html or ${leak}), then stop.`, tokens).length, 0);
  assert.equal(scanText("f", `Pick one, for example ${leak}`, tokens).length, 0);
});

test("portability: a guidance value, a verification entry, a commented template example and the install source pass", () => {
  const guided = { ...promptConfig, guidance: "Keep client/ code in the repository.\nRun npm run typecheck first.", verification: [{ name: "shots", paths: ["client/**"], command: "npm run screenshots", artifact: "screenshots of client/ views" }] };
  const cases = { implementer: ROLE_CASES.implementer, supervisor: EXTRA_CASES.supervisor, intake: EXTRA_CASES.intake };
  assert.deepEqual(scanPrompts(cases, guided, tokens, []).problems, []);
  // The config values reach the prompt as placeholders, so the real value never gets a match.
  assert.match(EXTRA_CASES.intake[0](neutralize(guided)), /CONFIG_GUIDANCE/);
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
