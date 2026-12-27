// Board-only mode reads .github/apm/config.yml, then .github/apm.example.yml, then the v1 file .github/apm.yml
// (workflow/spec/config.md, section P6). W1 belongs to the old shared file, W2 to both shared files. The v1 file gets neither.
// A fake `gh` script stands in for GitHub: a file under its directory answers a contents path, a missing one is a 404.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { settingsSchema, type Settings } from "../shared/contracts.ts";
import { useStore } from "../server/config.ts";
import { clearWorkflowCache, repoWorkflow, WORKFLOW_FILES } from "../server/workflow.ts";
import { W1, W2 } from "../shared/repo-config.mjs";

const SCRIPT = `#!/bin/sh
D="$FAKE_GH_DIR"
echo "$*" >> "$D/calls"
case "$2" in
  repos/*/contents/*)
    f="$D/files/$(echo "\${2#repos/*/*/contents/}" | tr '/' '_')"
    if [ -e "$f" ]; then cat "$f"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
const dirs: string[] = [];
let n = 0;
afterEach(() => {
  clearWorkflowCache();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NEW = ".github/apm/config.yml";
const OLD = ".github/apm.example.yml";
const V1 = ".github/apm.yml";
const config = (maintainer: string) => `maintainers:\n  - ${maintainer}\napproveCommand: /approve\n`;

// `files` maps a repository path to its text. Returns the repository name and the calls gh got.
function rig(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-paths-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "files"));
  fs.writeFileSync(path.join(dir, "calls"), "");
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "files", rel.replaceAll("/", "_")), text);
  const ghPath = path.join(dir, "gh");
  fs.writeFileSync(ghPath, SCRIPT, { mode: 0o755 });
  const repo = `acme/paths${n++}`;
  process.env.FAKE_GH_DIR = dir;
  const values: Settings = { ...settingsSchema.parse({}), repos: [repo], ghPath };
  useStore({ read: async () => ({ status: "valid", values }) } as never);
  return { repo, calls: () => fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
}

test("the board lists the files in the order of section P6, the v1 file last", () => {
  assert.deepEqual(WORKFLOW_FILES, [NEW, OLD, V1]);
});

test("new file only: it is read, with no warning (the old path is probed once for W2)", async () => {
  const t = rig({ [NEW]: config("new-boss") });
  const w = await repoWorkflow(t.repo);
  assert.equal(w.file, NEW);
  assert.deepEqual(w.workflow.maintainers, ["new-boss"]);
  assert.equal(w.warning, null);
  assert.ok(t.calls().some((c) => c.includes(`contents/${OLD}`)), "the old path is probed once for W2");
});

test("old shared file only: it is read with W1", async () => {
  const t = rig({ [OLD]: config("old-boss") });
  const w = await repoWorkflow(t.repo);
  assert.equal(w.file, OLD);
  assert.deepEqual(w.workflow.maintainers, ["old-boss"]);
  assert.equal(w.warning, W1);
});

test("both shared files: the new file is used, with W2, and the files are never merged", async () => {
  const t = rig({ [NEW]: config("new-boss"), [OLD]: config("old-boss") });
  const w = await repoWorkflow(t.repo);
  assert.equal(w.file, NEW);
  assert.deepEqual(w.workflow.maintainers, ["new-boss"]);
  assert.equal(w.warning, W2);
});

test("the v1 file is read last and gets neither warning", async () => {
  const t = rig({ [V1]: config("v1-boss") });
  const w = await repoWorkflow(t.repo);
  assert.equal(w.file, V1);
  assert.deepEqual(w.workflow.maintainers, ["v1-boss"]);
  assert.equal(w.warning, null);
  const both = rig({ [OLD]: config("old-boss"), [V1]: config("v1-boss") });
  const o = await repoWorkflow(both.repo);
  assert.equal(o.file, OLD, "the v1 file is not read when a shared file exists");
  assert.equal(o.warning, W1);
});

test("no file: the defaults, with no warning", async () => {
  const t = rig({});
  const w = await repoWorkflow(t.repo);
  assert.equal(w.source, "defaults");
  assert.equal(w.file, null);
  assert.equal(w.warning, null);
});
