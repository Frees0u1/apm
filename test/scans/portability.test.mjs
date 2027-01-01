// Portability scan (dev only): shipped instruction text and the rendered prompt of every role must not name this
// repository's own commands or paths. The check code stays out of package.json `files`, so it never ships.
// The helpers live in portability-scan.mjs; portability-scenarios.test.mjs runs them against other stacks.
// Coverage and limits: docs/skill-kit-maintenance.md, section "Portability checks".

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { rolePrompt } from "../../workflow/lib/engine/launcher.mjs";
import { ROLES } from "../../workflow/lib/report.mjs";
import { ALLOW, EXTRA_CASES, H, REPO, ROLE_CASES, allowed, neutralize, pkg, promptConfig, read, renderCases, repoConfig, run, scanPrompts, scanText, supervisor, tokens } from "./portability-scan.mjs";

// ---- Shipped files ---------------------------------------------------------------------------------------------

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
    else if (rel === "workflow") {
      walk("workflow/templates", (f) => /\.(ya?ml|md)$/.test(f));
      walk("workflow/spec", (f) => f.endsWith(".md"));
    }
  }
  return out;
}

// The spec names the kit's own source files (workflow/lib/..., shared/...) on purpose, so a spec file is scanned for the
// commands and variables of this repository only. Those are the parts that tell an agent what to run or set.
const SPEC_LABELS = ["command", "variable"];
// The design spec is an instruction for agents of any repository, so it is scanned for every token, paths included.
const isSpec = (file) => file.startsWith("workflow/spec/") && file !== "workflow/spec/design-review.md";

function scanShipped(files, tokens, allow) {
  const problems = [];
  const used = new Set();
  for (const file of files) {
    const yaml = /\.ya?ml$/.test(file);
    const fileTokens = isSpec(file) ? tokens.filter((t) => SPEC_LABELS.includes(t.label)) : tokens;
    for (const hit of scanText(file, read(file), fileTokens, { yaml })) {
      const entry = allowed(hit, allow);
      if (entry) used.add(entry);
      else problems.push(`${hit.file}:${hit.line}: ${hit.token} (${hit.text.slice(0, 100)})`);
    }
  }
  return { problems, used };
}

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
  const all = renderCases({ ...ROLE_CASES, ...EXTRA_CASES }, promptConfig).join("\n");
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

test("portability: the scan reads every spec file and finds a variable that stands alone", () => {
  const files = shippedFiles();
  assert.ok(files.includes("workflow/spec/design-review.md"));
  assert.ok(files.every((f) => !f.startsWith("workflow/spec/") || f.endsWith(".md")));
  // A variable with no command next to it is a leak. A kit source path in a spec file is not.
  const planted = "Set `APM_KEEP_BUILD=1` before the capture.\nSee workflow/lib/engine/x.mjs.\n";
  const specTokens = tokens.filter((t) => SPEC_LABELS.includes(t.label));
  assert.deepEqual(scanText("workflow/spec/x.md", planted, specTokens).map((h) => h.token), ["APM_KEEP_BUILD"]);
  assert.equal(scanText("f", "APM_KEEP_BUILD_X and MY_APM_KEEP_BUILD", tokens).length, 0);
  // An exception covers its justified wording only. The same token as an instruction in the same file stays a leak.
  const entry = ALLOW.find((a) => a.file === "workflow/spec/permissions.md" && a.token === "APM_KEEP_BUILD");
  const mention = "A name that changes which program runs is refused: `PATH`, `APM_*` (but `APM_KEEP_BUILD`).";
  const assignment = "Set `APM_KEEP_BUILD=1` before the capture.";
  const [ok] = scanText("workflow/spec/permissions.md", mention, specTokens);
  const [leak] = scanText("workflow/spec/permissions.md", assignment, specTokens);
  assert.equal(allowed(ok, ALLOW), entry);
  assert.equal(allowed(leak, ALLOW), undefined);
  // The design spec carries no entry in the allow list, so a leak there is never excused.
  assert.ok(!ALLOW.some((a) => a.file === "workflow/spec/design-review.md"));
});

test("portability: shippedFiles fails when a scanned files entry is gone", () => {
  assert.throws(() => shippedFiles(["skills/", "agents/"]), /no longer lists workflow\//);
});
