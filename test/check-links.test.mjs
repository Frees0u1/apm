import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLinks, headingAnchors } from "../scripts/check-links.mjs";

const run = (obj, exclude = []) => {
  const files = new Map(Object.entries(obj));
  return checkLinks({ files, exists: (p) => files.has(p), exclude });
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
