import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isInside, realPath } from "../workflow/lib/paths.mjs";

test("a child below the root is inside; an equal path is inside unless strict", () => {
  assert.equal(isInside("/a/b/c", "/a/b"), true);
  assert.equal(isInside("/a/b", "/a/b"), true);
  assert.equal(isInside("/a/b", "/a/b", { strict: true }), false);
  assert.equal(isInside("/a/b/c", "/a/b", { strict: true }), true);
  assert.equal(isInside("/a/b/", "/a/b"), true);
});

test("a child named ..foo is inside; .. and ../x are outside", () => {
  assert.equal(isInside("/a/b/..foo", "/a/b"), true);
  assert.equal(isInside("/a/b/..foo/x", "/a/b", { strict: true }), true);
  assert.equal(isInside("/a", "/a/b"), false);
  assert.equal(isInside("/a/x", "/a/b"), false);
  assert.equal(isInside("/a/b/../x", "/a/b"), false);
});

test("a sibling that shares a name prefix is outside", () => {
  assert.equal(isInside("/a/bc", "/a/b"), false);
});

test("a path on another root is outside", () => {
  assert.equal(isInside(path.resolve("/x/y"), path.resolve("/a/b")), false);
  assert.equal(isInside("relative", path.resolve("/a/b")), false);
});

test("an empty argument is never inside", () => {
  assert.equal(isInside("", "/a"), false);
  assert.equal(isInside("/a", ""), false);
  assert.equal(isInside(undefined, "/a"), false);
  assert.equal(isInside("/a", null), false);
});

test("real: true compares real paths; a missing path is compared as written", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paths-test-")));
  try {
    const root = path.join(tmp, "root");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    const link = path.join(root, "link");
    fs.symlinkSync(outside, link);
    assert.equal(isInside(link, root), true);
    assert.equal(isInside(link, root, { real: true }), false);
    const alias = path.join(tmp, "alias");
    fs.symlinkSync(root, alias);
    fs.writeFileSync(path.join(root, "x"), "");
    assert.equal(isInside(path.join(alias, "x"), root), false);
    assert.equal(isInside(path.join(alias, "x"), root, { real: true }), true);
    assert.equal(isInside(alias, root, { real: true, strict: true }), false);
    assert.equal(isInside(path.join(root, "gone"), root, { real: true }), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("realPath resolves a symlink, and a missing child through its nearest existing parent", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-realpath-")));
  try {
    fs.mkdirSync(path.join(dir, "target"));
    fs.symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
    assert.equal(realPath(path.join(dir, "link")), path.join(dir, "target"));
    assert.equal(realPath(path.join(dir, "link", "a", "b")), path.join(dir, "target", "a", "b"));
    assert.equal(realPath(path.join(dir, "missing")), path.join(dir, "missing"));
    assert.equal(isInside(path.join(dir, "link", "gone"), path.join(dir, "target"), { real: true }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
