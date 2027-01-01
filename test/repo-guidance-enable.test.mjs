// This repository's own `guidance` value: the value is valid and says only what the Kit for All rule says, every
// role prompt carries it once, a reused session gets no repeat, and a repository with no value or its own value gets
// no text from this one. Everything is a pure render: no port, socket, network or state directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { guidanceErrors, GUIDANCE_MAX_LENGTH } from "../shared/config-schema.mjs";
import { GUIDANCE_FRAME, GUIDANCE_SKILL_RULE, guidanceLines } from "../shared/guidance-rule.mjs";
import { draftPrompt } from "../shared/request.ts";
import { kitFormats } from "../server/formats.ts";
import { guidanceDeltaLines, guidanceHash } from "../workflow/lib/engine/guidance-rule.mjs";
import { rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { supervisorBrief, supervisorPrompt } from "../workflow/lib/engine/supervisor-brief.mjs";

const repoConfig = YAML.parse(fs.readFileSync(path.join(path.dirname(KIT_ROOT), ".github", "apm", "config.yml"), "utf8"));
const OWN = repoConfig.guidance;
const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const bare = { ...base, root: "/repo", dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
const withGuidance = (guidance) => ({ ...bare, guidance });
const OTHER = "Prefer small PRs.\nKeep tests close.";

const JOBS = [
  { role: "planner", issue: 12 },
  { role: "implementer", issue: 12, pr: null, phase: "implement" },
  { role: "implementer", issue: 12, pr: null, phase: "implement", stablePromptPrefix: true },
  { role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } },
  { role: "reviewer", issue: 12, pr: 30, review: { focus: "x", paths: [], head: "a".repeat(40), slot: 0 } },
  { role: "follow-up", followUp: "fu-1", followUpRecord: { id: "fu-1", topic: "t", schedule: "daily", prompt: "p" } },
];
const FRAME_OPEN = GUIDANCE_FRAME.open;
const count = (text, part) => text.split(part).length - 1;
const SUP = { repo: "acme/widgets", root: "/repo", rules: [], decisions: [] };
const draft = (guidance, intakeGuidance = "") => draftPrompt({
  repo: "acme/widgets", text: "the login button is grey", formats: kitFormats(), labels: [], guidance,
  intake: { state: "Triage", guidance: intakeGuidance },
});

test("the value is valid, short and names the Kit for All rule (#2679 AC-1)", () => {
  assert.equal(typeof OWN, "string");
  assert.deepEqual(guidanceErrors(OWN), []);
  assert.ok(OWN.trim().length <= 1200 && OWN.length <= GUIDANCE_MAX_LENGTH, `${OWN.trim().length} characters`);
  assert.match(OWN, /AGENTS\.md/);
  assert.match(OWN, /Kit for All/);
  assert.match(OWN, /any repository/);
  assert.match(OWN, /Old workflows keep working/);
  assert.match(OWN, /off by default/);
  assert.match(OWN, /concrete evidence/);
  assert.match(OWN, /adds no approval step/);
  // Preference only: no authority, permission, review-scope or priority text, and no machine detail.
  assert.doesNotMatch(OWN, /\b(permission|allow|grant|priority|reviewer|scope)\b/i);
  assert.doesNotMatch(OWN, /\/Users\/|\/home\/|@|https?:/);
});

test("every role prompt carries the repository guidance once, in its frame (#2679 AC-2)", () => {
  const cfg = withGuidance(OWN);
  const block = guidanceLines(cfg).join("\n");
  for (const provider of ["claude", "codex"]) {
    for (const job of JOBS) {
      const prompt = rolePrompt({ ...job, provider }, "r1", cfg);
      assert.equal(count(prompt, block), 1, `${provider} ${job.role}`);
      assert.equal(count(prompt, FRAME_OPEN), 1, `${provider} ${job.role}: one frame`);
    }
  }
  const first = supervisorPrompt({ ...SUP, guidance: OWN });
  assert.equal(count(first, block), 1, "supervisor first prompt");
});

test("a reused session with an equal hash gets no guidance lines (#2679 AC-2)", () => {
  const cfg = withGuidance(OWN);
  const hash = guidanceHash(cfg);
  assert.ok(hash);
  const delta = guidanceDeltaLines(hash, cfg);
  assert.deepEqual(delta, []);
  for (const job of JOBS) {
    const prompt = rolePrompt({ ...job, provider: "claude", guidanceDelta: delta }, "r2", cfg);
    assert.equal(count(prompt, FRAME_OPEN), 0, `${job.role}: continued turn`);
    assert.equal(prompt, rolePrompt({ ...job, provider: "claude", guidanceDelta: [] }, "r2", bare), `${job.role}: same as no guidance`);
  }
  const brief = supervisorBrief({ repo: "acme/widgets", timeZone: "UTC", guidanceDelta: delta });
  assert.equal(count(brief, FRAME_OPEN), 0, "supervisor later brief");
  assert.equal(brief, supervisorBrief({ repo: "acme/widgets", timeZone: "UTC" }));
});

test("a later supervisor brief carries a line only for a changed or removed value (#2679 AC-2)", () => {
  const cfg = withGuidance(OWN);
  const changed = supervisorBrief({ repo: "acme/widgets", timeZone: "UTC", guidanceDelta: guidanceDeltaLines("old-hash", cfg) });
  assert.equal(count(changed, FRAME_OPEN), 1);
  assert.match(changed, /The repository guidance changed since your last turn\./);
  const removed = supervisorBrief({ repo: "acme/widgets", timeZone: "UTC", guidanceDelta: guidanceDeltaLines(guidanceHash(cfg), bare) });
  assert.equal(count(removed, FRAME_OPEN), 0);
  assert.match(removed, /The repository guidance was removed since your last turn\./);
});

test("setup gets no guidance: the engine builds no prompt for the setup role (#2679 AC-4)", () => {
  assert.throws(() => rolePrompt({ role: "setup", provider: "claude" }, "r1", withGuidance(OWN)), /no report envelope for the setup role/);
});

test("a repository with no guidance gets prompts byte-identical to no key and none of this text (#2679 AC-3)", () => {
  for (const job of JOBS) {
    const plain = rolePrompt({ ...job, provider: "claude" }, "r1", bare);
    for (const value of ["", "  \n\t ", undefined]) {
      const prompt = rolePrompt({ ...job, provider: "claude" }, "r1", withGuidance(value));
      assert.equal(prompt, plain, `${job.role} ${JSON.stringify(value)}`);
    }
    // The verifier includes the fixed rule even when the repository has no guidance.
    const content = job.role === "verifier" ? plain.replace(GUIDANCE_SKILL_RULE, "") : plain;
    assert.doesNotMatch(content, /Kit for All|Repository guidance/, job.role);
  }
  const plainSupervisor = supervisorPrompt(SUP);
  assert.equal(supervisorPrompt({ ...SUP, guidance: "" }), plainSupervisor);
  assert.doesNotMatch(plainSupervisor, /Kit for All|Repository guidance/);
  const plainDraft = draft("");
  assert.equal(draft(undefined), plainDraft);
  assert.doesNotMatch(plainDraft, /Kit for All|Repository guidance/);
});

test("a repository with its own guidance gets only its own text (#2679 AC-3)", () => {
  const cfg = withGuidance(OTHER);
  const block = guidanceLines(cfg).join("\n");
  for (const job of JOBS) {
    const prompt = rolePrompt({ ...job, provider: "claude" }, "r1", cfg);
    assert.equal(count(prompt, block), 1, job.role);
    assert.doesNotMatch(prompt, /Kit for All/, job.role);
    // Only the framed block differs from the prompt with no guidance (role text may name AGENTS.md on its own).
    assert.equal(prompt.replace(`${block}\n\n`, ""), rolePrompt({ ...job, provider: "claude" }, "r1", bare), `${job.role}: nothing else changes`);
  }
  const sup = supervisorPrompt({ ...SUP, guidance: OTHER });
  assert.equal(count(sup, block), 1);
  assert.doesNotMatch(sup, /Kit for All/);
  const own = draft(OTHER, "Name the screen.");
  assert.equal(count(own, block), 1);
  assert.match(own, /# Repository guidance\n\nName the screen\./);
  assert.doesNotMatch(own, /Kit for All/);
});

test("board intake carries this repository's guidance once, before the intake guidance (#2679 AC-3)", () => {
  const block = guidanceLines({ guidance: OWN }).join("\n");
  const prompt = draft(OWN, "Name the screen.");
  assert.equal(count(prompt, block), 1);
  assert.ok(prompt.indexOf(block) < prompt.indexOf("# Repository guidance\n\nName the screen."));
});
