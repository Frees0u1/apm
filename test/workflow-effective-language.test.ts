// The board reads submit.language from the config view of the checkout (a profile or an override can replace the
// repository value) and falls back to the repository file value when there is no checkout or the read fails.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_WORKFLOW, type RepoWorkflow } from "../shared/contracts.ts";
import { withEffectiveLanguage, withEffectiveLanguages } from "../server/workflow.ts";

const flow = (repo: string, language = "en"): RepoWorkflow => ({
  repo, source: "file", file: ".github/apm.example.yml", url: `https://github.com/${repo}`, error: null, warning: null,
  workflow: { ...DEFAULT_WORKFLOW, submit: { language } },
});

test("effective language: the value of the config view replaces the repository value and nothing else changes", async () => {
  const w = flow("acme/a");
  const out = await withEffectiveLanguage(w, async () => "zh-CN");
  assert.equal(out.workflow.submit.language, "zh-CN");
  assert.deepEqual({ ...out, workflow: { ...out.workflow, submit: w.workflow.submit } }, w);
  assert.equal(w.workflow.submit.language, "en");
});

test("effective language: no checkout, a failed read, no value or a value that is not a tag keeps the repository value", async () => {
  const w = flow("acme/a", "ja");
  for (const read of [async () => { throw new Error("no checkout"); }, async () => null, async () => undefined, async () => "Chinese", async () => 5 as unknown as string]) {
    assert.equal((await withEffectiveLanguage(w, read)).workflow.submit.language, "ja");
  }
});

test("effective language: one failed read of a repository does not change the others", async () => {
  const out = await withEffectiveLanguages([flow("acme/a"), flow("acme/b"), flow("acme/c")], async (repo) => {
    if (repo === "acme/b") throw new Error("no checkout");
    return repo === "acme/a" ? "zh-CN" : "en";
  });
  assert.deepEqual(out.map((x) => x.workflow.submit.language), ["zh-CN", "en", "en"]);
});
