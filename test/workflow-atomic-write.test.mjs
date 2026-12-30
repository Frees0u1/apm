import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWrite } from "../workflow/lib/atomic-write.mjs";
import * as skills from "../workflow/lib/skills.mjs";

const makeTmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("atomicWrite creates parent directories, applies mode and dirMode, and leaves no temp files", () => {
  const dir = makeTmp("apm-atomic-");
  try {
    const nested = path.join(dir, "secret", "sub");
    const target = path.join(nested, "token.json");
    atomicWrite(target, '{"ok":true}\n', { mode: 0o600, dirMode: 0o700 });
    assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}\n');
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.equal(fs.statSync(nested).mode & 0o777, 0o700);
    }
    assert.deepEqual(fs.readdirSync(nested), ["token.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomicWrite leaves existing target unchanged and removes temp file when rename fails", (t) => {
  const dir = makeTmp("apm-atomic-rename-");
  try {
    const target = path.join(dir, "state.json");
    atomicWrite(target, '{"v":1}\n');
    t.mock.method(fs, "renameSync", () => {
      const err = new Error("simulated rename failure");
      err.code = "EEXIST";
      throw err;
    });
    assert.throws(() => atomicWrite(target, '{"v":2}\n'), /simulated rename failure/);
    assert.equal(fs.readFileSync(target, "utf8"), '{"v":1}\n');
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomicWrite keeps the existing temp file and target and rethrows EEXIST when the exclusive write collides", (t) => {
  const dir = makeTmp("apm-atomic-collide-");
  try {
    const target = path.join(dir, "state.json");
    atomicWrite(target, '{"v":1}\n');
    t.mock.method(crypto, "randomBytes", () => Buffer.from([1, 2, 3, 4, 5, 6]));
    const tmp = `${target}.${process.pid}.010203040506.tmp`;
    fs.writeFileSync(tmp, "other writer\n");
    assert.throws(() => atomicWrite(target, '{"v":2}\n'), { code: "EEXIST" });
    assert.equal(fs.readFileSync(tmp, "utf8"), "other writer\n");
    assert.equal(fs.readFileSync(target, "utf8"), '{"v":1}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomicWrite preserves original error when write fails and cleanup also fails", (t) => {
  const dir = makeTmp("apm-atomic-write-");
  try {
    const target = path.join(dir, "config.yml");
    atomicWrite(target, "before: true\n");
    const realWrite = fs.writeFileSync.bind(fs);
    t.mock.method(fs, "writeFileSync", (file, data, opts) => {
      // Create the temp file first, then simulate a mid-write failure.
      realWrite(file, "partial", opts);
      throw new Error("simulated write failure");
    });
    const origRm = fs.rmSync.bind(fs);
    t.mock.method(fs, "rmSync", (p, opts) => {
      if (String(p).endsWith(".tmp")) throw new Error("cleanup failed");
      return origRm(p, opts);
    });
    assert.throws(() => atomicWrite(target, "after: true\n"), /simulated write failure/);
    assert.equal(fs.readFileSync(target, "utf8"), "before: true\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("skills.install leaves previous skill intact with no staging leftovers when copy fails", (t) => {
  const root = makeTmp("apm-skills-copy-");
  try {
    const config = { root, providers: {} };
    skills.install(config, "claude", "project", root);
    const { units } = skills.plan(config, "claude", "project", root);
    const dirUnit = units.find((u) => u.remove !== u.entry && u.files.some((f) => f.copyFrom)) || units.find((u) => u.remove !== u.entry);
    assert.ok(dirUnit, "expected at least one directory skill unit");
    const beforeEntry = fs.readFileSync(dirUnit.entry, "utf8");
    const marker = path.join(dirUnit.remove, "keep-marker.txt");
    atomicWrite(marker, "previous-install\n");

    const hasCopy = dirUnit.files.some((f) => f.copyFrom);
    if (hasCopy) {
      t.mock.method(fs, "copyFileSync", () => {
        throw new Error("simulated copy failure");
      });
    } else {
      const realWrite = fs.writeFileSync.bind(fs);
      let failed = false;
      t.mock.method(fs, "writeFileSync", (file, data, opts) => {
        if (!failed && String(file).includes(".stage.")) {
          failed = true;
          throw new Error("simulated stage write failure");
        }
        return realWrite(file, data, opts);
      });
    }

    assert.throws(() => skills.install(config, "claude", "project", root), /simulated .* failure/);
    assert.equal(fs.readFileSync(dirUnit.entry, "utf8"), beforeEntry);
    assert.equal(fs.readFileSync(marker, "utf8"), "previous-install\n");
    const parentEntries = fs.readdirSync(path.dirname(dirUnit.remove));
    assert.deepEqual(parentEntries.filter((n) => n.includes(".stage.") || n.includes(".bak.")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("skills.install restores previous skill and cleans staging dir when swap rename fails", (t) => {
  const root = makeTmp("apm-skills-swap-");
  try {
    const config = { root, providers: {} };
    skills.install(config, "claude", "project", root);
    const { units } = skills.plan(config, "claude", "project", root);
    const dirUnit = units.find((u) => u.remove !== u.entry);
    assert.ok(dirUnit, "expected a directory skill unit");
    const beforeEntry = fs.readFileSync(dirUnit.entry, "utf8");
    const marker = path.join(dirUnit.remove, "keep-marker.txt");
    atomicWrite(marker, "previous-install\n");

    const realRename = fs.renameSync.bind(fs);
    let swapFailed = false;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (!swapFailed && String(from).includes(".stage.") && to === dirUnit.remove) {
        swapFailed = true;
        throw new Error("simulated swap rename failure");
      }
      return realRename(from, to);
    });

    assert.throws(() => skills.install(config, "claude", "project", root), /simulated swap rename failure/);
    assert.equal(fs.readFileSync(dirUnit.entry, "utf8"), beforeEntry);
    assert.equal(fs.readFileSync(marker, "utf8"), "previous-install\n");
    const parentEntries = fs.readdirSync(path.dirname(dirUnit.remove));
    assert.deepEqual(parentEntries.filter((n) => n.includes(".stage.") || n.includes(".bak.")), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
