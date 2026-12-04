import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { assignDomains, DEFAULT_DOMAINS, plan, planSlices, reviewProviders, splitByModule } from "../workflow/lib/review.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
// Template values overridden as objects (not text), validated like a real file.
const parsed = (over = {}) => parseConfig(YAML.stringify({ ...YAML.parse(template), ...over }));
const configWith = (over) => parsed(over).config;
const shape = (slices) => slices.map((s) => `${s.domain}:${s.files.join(",")}`);

test("domains: first matching domain wins; tests follow the code they test; unmatched is other", () => {
  const d = assignDomains(["client/Board.tsx", "server/api.ts", "test/api.test.ts", "test/Board.test.tsx", "test/only.test.ts", "README.md", "assets/logo.png"], DEFAULT_DOMAINS);
  assert.equal(d.get("client/Board.tsx"), "frontend");
  assert.equal(d.get("server/api.ts"), "backend");
  assert.equal(d.get("test/api.test.ts"), "backend");
  assert.equal(d.get("test/Board.test.tsx"), "frontend");
  assert.equal(d.get("test/only.test.ts"), "backend"); // no changed code with that name: its own globs decide
  assert.equal(d.get("README.md"), "docs");
  assert.equal(d.get("assets/logo.png"), "other");
});

test("two domains: one slice each, with that domain's focus", () => {
  const s = planSlices(["client/a.tsx", "client/b.tsx", "server/x.ts", "server/y.ts"], DEFAULT_DOMAINS, 2);
  assert.deepEqual(shape(s), ["backend:server/x.ts,server/y.ts", "frontend:client/a.tsx,client/b.tsx"]);
  assert.match(s[0].focus, /error handling/);
  assert.match(s[1].focus, /accessibility/);
});

test("single domain: split in halves by module, by file when there is one directory", () => {
  assert.deepEqual(shape(planSlices(["server/a/1.ts", "server/a/2.ts", "server/b/3.ts"], DEFAULT_DOMAINS, 2)), ["backend-1:server/a/1.ts,server/a/2.ts", "backend-2:server/b/3.ts"]);
  assert.deepEqual(shape(planSlices(["server/1.ts", "server/2.ts", "server/3.ts", "server/4.ts"], DEFAULT_DOMAINS, 2)), ["backend-1:server/1.ts,server/4.ts", "backend-2:server/2.ts,server/3.ts"]);
  assert.deepEqual(shape(planSlices(["server/1.ts"], DEFAULT_DOMAINS, 2)), ["backend:server/1.ts"]);
  assert.deepEqual(planSlices([], DEFAULT_DOMAINS, 2), []);
  assert.deepEqual(splitByModule(["a/1", "a/2", "a/3", "b/1"], 2), [["a/1", "a/2", "a/3"], ["b/1"]]);
});

test("tiny and many domains: one-file domains fold in, and the cap is never exceeded", () => {
  const files = ["client/a.tsx", "client/b.tsx", "server/x.ts", "server/y.ts", "docs/guide.md", "assets/logo.png"];
  const two = planSlices(files, DEFAULT_DOMAINS, 2);
  assert.equal(two.length, 2);
  assert.deepEqual(two.flatMap((s) => s.files).sort(), [...files].sort()); // nothing lost
  assert.ok(two.some((s) => s.domain.includes("+"))); // merged slice names both domains
  const three = planSlices(files, DEFAULT_DOMAINS, 3);
  assert.equal(three.length, 3);
  assert.ok(planSlices(files, DEFAULT_DOMAINS, 1).length === 1);
  // Only one-file domains: each keeps its reviewer (nothing larger to fold into).
  assert.deepEqual(shape(planSlices(["client/a.tsx", "server/x.ts"], DEFAULT_DOMAINS, 2)), ["backend:server/x.ts", "frontend:client/a.tsx"]);
  // A big domain plus a one-file domain: the file folds in and the result splits by module.
  const folded = planSlices(["server/a/1.ts", "server/a/2.ts", "server/b/3.ts", "README.md"], DEFAULT_DOMAINS, 2);
  assert.deepEqual(folded.map((s) => s.domain), ["backend+docs-1", "backend+docs-2"]);
});

test("custom domains from config replace the defaults", () => {
  const domains = [{ name: "engine", paths: ["engine/**"], focus: "determinism" }];
  assert.deepEqual(shape(planSlices(["engine/a.c", "tools/b.py"], domains, 2)), ["engine:engine/a.c", "other:tools/b.py"]);
});

test("providers: round-robin in review.providers order, default is dispatch provider then configured ones", () => {
  const solo = configWith();
  assert.deepEqual(reviewProviders(solo), ["claude"]);
  const both = configWith({ providers: { codex: { models: {} } } });
  assert.deepEqual(reviewProviders(both), ["claude", "codex"]);
  const files = ["client/a.tsx", "client/b.tsx", "server/x.ts", "server/y.ts"];
  const slices = plan({ ...both, review: { ...both.review, maxReviewers: 2 } }, files, { base: "origin/main" });
  assert.deepEqual(slices.map((s) => `${s.domain}:${s.provider}`), ["backend:claude", "frontend:codex"]);
  assert.equal(slices[0].skill, "code-review");
  assert.match(slices[0].command.at(-1), /server\/x.ts server\/y.ts/);
  assert.equal(slices[1].skill, null);
  assert.deepEqual(slices[1].command.slice(0, 5), ["codex", "exec", "review", "--base", "origin/main"]);
  assert.match(slices[1].command.at(-1), /client\/a.tsx client\/b.tsx/);
  const ordered = configWith({ providers: { codex: { models: {} } }, review: { providers: ["codex", "claude"], maxReviewers: 3 } });
  assert.deepEqual(plan(ordered, ["client/a.tsx", "client/b.tsx", "server/x.ts", "server/y.ts", "docs/a.md", "docs/b.md"], { base: "b" }).map((s) => s.provider), ["codex", "claude", "codex"]);
});

test("review config: custom review command placeholders and validation", () => {
  const c = configWith({ providers: { claude: { review: { skill: "", command: ["rv", "--from={base}", "{files}"] } } } });
  const [slice] = plan({ ...c, review: { ...c.review, maxReviewers: 1 } }, ["server/a.ts", "server/b.ts"], { base: "main" });
  assert.deepEqual(slice.command, ["rv", "--from=main", "server/a.ts server/b.ts"]);
  assert.match(parsed({ review: { providers: ["ghost"], maxReviewers: 0, domains: [{ name: "x" }] } }).errors.join(), /ghost[\s\S]*maxReviewers[\s\S]*domains/);
});

test("review plan: a reviewer's model comes from roles.reviewer and reaches a command through {model}", () => {
  const { config } = parseConfig(fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8"));
  const c = { ...config, providers: { claude: { roles: { reviewer: "standard" } } } };
  const [slice] = plan(c, ["server/a.ts"], { base: "main" });
  assert.equal(slice.model, "sonnet");
  assert.ok(slice.command.includes("--model=sonnet"), slice.command.join(" "));
  const [none] = plan(config, ["server/a.ts"], { base: "main" });
  assert.equal(none.model, "");
  assert.ok(!none.command.some((a) => a.startsWith("--model")), "no model, no flag");
});
