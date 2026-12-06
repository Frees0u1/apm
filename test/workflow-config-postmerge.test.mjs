import assert from "node:assert/strict";
import test from "node:test";
import { formatPlan, matchPipeline, planPostMerge, proposePipeline } from "../workflow/lib/config/postmerge.mjs";

const PIPELINES = [
  {
    id: "kit-release",
    when: { base: "main", paths: ["bin/**", "workflow/**"] },
    steps: [
      { id: "pull", run: "git pull --ff-only", cwd: "primary" },
      { id: "install", run: "npm install -g ./apm-*.tgz", cwd: "primary", machine: true },
      { id: "plugin", run: "paseo plugin update apm --yes", machine: true },
      { id: "verify", run: "apm-flow version", expect: "{{mergedSha7}}" },
    ],
    onFailure: "deployer",
    deployer: { brief: ".github/apm/post-merge.md", when: "on-failure" },
  },
  { id: "release-branch", when: { base: "release/*" }, steps: [{ id: "tag-check", run: "node scripts/check-release.mjs" }], deployer: { brief: ".github/apm/post-merge-release.md", when: "always" } },
  { id: "docs-only", when: { paths: ["docs/**", "*.md"], only: true }, steps: [] },
  { id: "labelled", when: { labels: ["Area:Board"], type: ["Bug", "Feature"], head: "agent/*" }, steps: [{ id: "board", run: "paseo plugin reload apm", machine: true }] },
];

test("post-merge: conditions on base, head, paths (only), labels and type all have to hold", () => {
  assert.equal(matchPipeline(PIPELINES[0], { base: "main", files: ["bin/apm-flow.mjs"] }).ok, true);
  assert.match(matchPipeline(PIPELINES[0], { base: "dev", files: ["bin/apm-flow.mjs"] }).reasons[0], /base dev is not main/);
  assert.match(matchPipeline(PIPELINES[0], { base: "main", files: ["README.md"] }).reasons[0], /no changed file/);
  assert.equal(matchPipeline(PIPELINES[1], { base: "release/0.7" }).ok, true, "a branch glob spans the slash");
  assert.equal(matchPipeline(PIPELINES[2], { files: ["docs/a.md", "README.md"] }).ok, true);
  assert.equal(matchPipeline(PIPELINES[2], { files: ["docs/a.md", "bin/x.mjs"] }).ok, false);
  assert.equal(matchPipeline(PIPELINES[2], { files: [] }).ok, false, "only: true needs at least one file");
  assert.equal(matchPipeline(PIPELINES[3], { head: "agent/issue-9", labels: ["Area:Board"], type: "Bug" }).ok, true);
  assert.equal(matchPipeline(PIPELINES[3], { head: "agent/issue-9", labels: ["Area:Board"], type: "Task" }).ok, false);
  assert.equal(matchPipeline({ id: "x", steps: [] }, {}).ok, true);
});

test("post-merge: every matching pipeline in file order; machine steps skipped or overridden by the profile", () => {
  const plan = planPostMerge(
    { pipelines: PIPELINES, skip: ["plugin"], overrides: { "kit-release.install": { run: "npm install -g ./apm-*.tgz --prefix ~/.local" } }, env: { NPM_CONFIG_PREFIX: "/opt/homebrew" } },
    { base: "main", head: "agent/issue-9", files: ["bin/apm-flow.mjs", "README.md"], labels: ["Area:Board"], type: "Feature" },
  );
  assert.deepEqual(plan.pipelines.map((p) => p.id), ["kit-release", "labelled"]);
  const steps = Object.fromEntries(plan.pipelines[0].steps.map((s) => [s.id, s]));
  assert.equal(steps.pull.action, "run");
  assert.equal(steps.plugin.action, "skip");
  assert.equal(steps.install.run, "npm install -g ./apm-*.tgz --prefix ~/.local");
  assert.equal(steps.install.overridden, true);
  assert.equal(steps.verify.expect, "{{mergedSha7}}");
  assert.equal(plan.pipelines[0].deployer.when, "on-failure");
  assert.deepEqual(plan.skipped.map((s) => s.id), ["release-branch", "docs-only"]);
  assert.deepEqual(plan.env, { NPM_CONFIG_PREFIX: "/opt/homebrew" });
  const text = formatPlan(plan, { label: "PR #7", base: "main", head: "agent/issue-9", files: ["a", "b"] });
  assert.match(text, /pipeline kit-release/);
  assert.match(text, /skip plugin/);
  assert.match(text, /overridden by profile/);
  assert.match(text, /not selected: docs-only/);
});

test("post-merge: an exclusive pipeline runs alone; no pipelines means the brief goes to a deployer", () => {
  const ex = [{ id: "a", steps: [] }, { id: "b", exclusive: true, steps: [] }, { id: "c", steps: [] }];
  const plan = planPostMerge({ pipelines: ex }, {});
  assert.deepEqual(plan.pipelines.map((p) => p.id), ["b"]);
  assert.deepEqual(plan.skipped.map((s) => s.id).sort(), ["a", "c"]);
  const legacy = planPostMerge(".github/apm/post-merge.md", {});
  assert.deepEqual(legacy.pipelines[0].deployer, { brief: ".github/apm/post-merge.md", when: "always" });
  assert.deepEqual(planPostMerge("", {}).pipelines, []);
});

test("post-merge: migrate proposes a pipeline from the fenced shell commands of post-merge.md", () => {
  const md = "# Post-merge\n\n```sh\ngit pull --ff-only\n# comment\n$ npm install -g ./apm-*.tgz\n```\n\n```json\n{}\n```\n\n```bash\npaseo plugin update apm --yes\n```\n";
  const p = proposePipeline(md);
  assert.deepEqual(p.steps.map((s) => [s.run, Boolean(s.machine)]), [["git pull --ff-only", false], ["npm install -g ./apm-*.tgz", true], ["paseo plugin update apm --yes", true]]);
  assert.equal(proposePipeline("no commands here"), null);
});
