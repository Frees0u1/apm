import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLinks, headingAnchors } from "../scripts/check-links.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const run = (obj, exclude = [], options = {}) => {
  const files = new Map(Object.entries(obj));
  const extraExists = new Set(options.extraExists ?? []);
  return checkLinks({
    files,
    exists: (p) => files.has(p) || extraExists.has(p),
    exclude,
    ...(options.packagedFiles !== undefined ? { packagedFiles: options.packagedFiles } : {}),
  });
};

test("a link to a missing file is reported with its line", () => {
  const p = run({ "docs/a.md": "x\n[b](b.md)\n" });
  assert.deepEqual(p, [{ file: "docs/a.md", line: 2, link: "b.md", problem: "missing" }]);
});

test("a missing heading anchor is reported", () => {
  const p = run({ "a.md": "[x](b.md#nope)", "b.md": "## Real\n" });
  assert.equal(p.length, 1);
  assert.equal(p[0].problem, "anchor");
});

test("a valid CJK anchor resolves", () => {
  const p = run({ "a.md": "[x](b.md#18-重启后迁移)", "b.md": "## 18. 重启后迁移\n" });
  assert.deepEqual(p, []);
});

test("duplicate headings get -1 suffixes", () => {
  const p = run({ "a.md": "[x](b.md#plans-1) [y](b.md#plans-2)", "b.md": "## Plans\n## Plans\n" });
  assert.equal(p.length, 1);
  assert.equal(p[0].link, "b.md#plans-2");
});

test("slug rules: numbers, backticks and punctuation", () => {
  assert.deepEqual([...headingAnchors("### 1.2 Plans\n## The `foo` & bar/baz\n")], ["12-plans", "the-foo--barbaz"]);
});

test("code spans in a heading stay literal", () => {
  assert.deepEqual([...headingAnchors("## `<worktree>` dir\n### `a [x](y)` z\n")], ["worktree-dir", "a-xy-z"]);
});

test("explicit <a id> targets and same-file fragments", () => {
  const p = run({ "a.md": '<a id="top"></a>\n[x](#top) [y](#gone)\n' });
  assert.equal(p.length, 1);
  assert.equal(p[0].link, "#gone");
});

test("links in code blocks and inline code are ignored", () => {
  const p = run({ "a.md": "```\n[x](nope.md)\n```\n`[y](nope.md)`\n" });
  assert.deepEqual(p, []);
});

test("headings in code fences give no anchor", () => {
  assert.deepEqual([...headingAnchors("```\n# fake\n```\n")], []);
});

test("an excluded file is not scanned but can be a target", () => {
  const p = run({ "CHANGELOG.md": "[x](gone.md)", "a.md": "[c](CHANGELOG.md)" }, ["CHANGELOG.md"]);
  assert.deepEqual(p, []);
});

test("external links are skipped", () => {
  assert.deepEqual(run({ "a.md": "[x](https://example.com/a#b)" }), []);
});

test("workflow/spec links outside package.json files are reported as unshipped", () => {
  const packagedFiles = ["workflow/", "shared/", "OVERVIEW.md", "OVERVIEW.*.md", "CHANGELOG.md"];
  const p = run(
    {
      "workflow/spec/config.md": [
        "[doc](../../docs/configuration.md#single-claude-subscription)",
        "[contrib](../../CONTRIBUTING.md)",
        "[sec](../../SECURITY.md)",
        "[gh](../../.github/apm/post-merge.md)",
      ].join("\n"),
      "docs/configuration.md": "## Single Claude subscription\n",
      "CONTRIBUTING.md": "# Contributing\n",
      "SECURITY.md": "# Security\n",
      ".github/apm/post-merge.md": "# Post-merge\n",
    },
    [],
    { packagedFiles },
  );
  assert.deepEqual(p, [
    { file: "workflow/spec/config.md", line: 1, link: "../../docs/configuration.md#single-claude-subscription", problem: "unshipped" },
    { file: "workflow/spec/config.md", line: 2, link: "../../CONTRIBUTING.md", problem: "unshipped" },
    { file: "workflow/spec/config.md", line: 3, link: "../../SECURITY.md", problem: "unshipped" },
    { file: "workflow/spec/config.md", line: 4, link: "../../.github/apm/post-merge.md", problem: "unshipped" },
  ]);
});

test("workflow/spec links to packaged directories, exact files and wildcards pass", () => {
  const packagedFiles = ["workflow/", "shared/", "scripts/eva/", "OVERVIEW.md", "OVERVIEW.*.md", "CHANGELOG.md"];
  const p = run(
    {
      "workflow/spec/a.md": [
        "# Top",
        "[spec](b.md#ok)",
        "[dir](../lib/engine/)",
        "[file](../../shared/markers.mjs)",
        "[eva](../../scripts/eva/report.mjs)",
        "[exact](../../CHANGELOG.md)",
        "[wild](../../OVERVIEW.zh-CN.md)",
        "[self](#top)",
        "[ext](https://example.com)",
      ].join("\n"),
      "workflow/spec/b.md": "## Ok\n",
      "OVERVIEW.zh-CN.md": "# Overview\n",
      "CHANGELOG.md": "# Changelog\n",
    },
    [],
    {
      packagedFiles,
      extraExists: ["workflow/lib/engine", "shared/markers.mjs", "scripts/eva/report.mjs"],
    },
  );
  assert.deepEqual(p, []);
});

test("wildcard package entries do not cross directory boundaries", () => {
  const packagedFiles = ["workflow/", "OVERVIEW.*.md"];
  const p = run(
    {
      "workflow/spec/a.md": "[ok](../../OVERVIEW.zh-CN.md)\n[bad](../../OVERVIEW.a/b.md)\n",
      "OVERVIEW.zh-CN.md": "# Overview\n",
      "OVERVIEW.a/b.md": "# Nested\n",
    },
    [],
    { packagedFiles },
  );
  assert.deepEqual(p, [{ file: "workflow/spec/a.md", line: 2, link: "../../OVERVIEW.a/b.md", problem: "unshipped" }]);
});

test("workflow/spec out-of-tree links are reported as unshipped", () => {
  const p = run(
    { "workflow/spec/a.md": "[escape](../../../outside.md)\n" },
    [],
    { packagedFiles: ["workflow/"] },
  );
  assert.deepEqual(p, [{ file: "workflow/spec/a.md", line: 1, link: "../../../outside.md", problem: "unshipped" }]);
});

test("non-spec files may still link to unshipped targets when packagedFiles is set", () => {
  const p = run(
    {
      "docs/a.md": "[contrib](../CONTRIBUTING.md)\n[b](b.md)\n",
      "docs/b.md": "# B\n",
      "CONTRIBUTING.md": "# Contributing\n",
    },
    [],
    { packagedFiles: ["workflow/"] },
  );
  assert.deepEqual(p, []);
});

test("checkLinks omits package-boundary checks when packagedFiles is not passed", () => {
  const p = run({
    "workflow/spec/a.md": "[doc](../../docs/b.md)\n",
    "docs/b.md": "# B\n",
  });
  assert.deepEqual(p, []);
});

test("real repository workflow/spec/*.md links stay inside package.json files", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const specDir = path.join(REPO, "workflow/spec");
  const files = new Map();
  for (const name of fs.readdirSync(specDir).filter((f) => f.endsWith(".md")).sort()) {
    const rel = `workflow/spec/${name}`;
    files.set(rel, fs.readFileSync(path.join(REPO, rel), "utf8"));
  }
  assert.ok(files.size > 0);
  const problems = checkLinks({
    files,
    exists: (p) => fs.existsSync(path.join(REPO, p)),
    exclude: [],
    packagedFiles: pkg.files,
  });
  assert.deepEqual(problems, []);
});
