import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncDir } from "../workflow/lib/fs-sync.mjs";

const dir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-fs-sync-")));

test("syncDir: syncs an existing directory in both modes", () => {
  const d = dir();
  assert.doesNotThrow(() => syncDir(d));
  assert.doesNotThrow(() => syncDir(d, { strict: true }));
});

test("syncDir: a missing directory is ignored by default and throws when strict", () => {
  const missing = path.join(dir(), "none");
  assert.doesNotThrow(() => syncDir(missing));
  assert.throws(() => syncDir(missing, { strict: true }), { code: "ENOENT" });
});
