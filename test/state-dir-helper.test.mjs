import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stateDirFrom } from "./state-dir-helper.mjs";

test("stateDirFrom: accepts an absolute folder under the temporary folder", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(stateDirFrom({ status: 0, stdout: `${dir}\n`, stderr: "" }), dir);
});

test("stateDirFrom: refuses a failed command, an empty or relative answer and a folder outside the temporary folder, with stderr (#1124)", () => {
  assert.throws(() => stateDirFrom({ status: 1, stdout: "", stderr: "boom" }), /state failed \(exit 1\): boom/);
  assert.throws(() => stateDirFrom({ status: 0, stdout: "\n", stderr: "" }), /not an absolute path/);
  assert.throws(() => stateDirFrom({ status: 0, stdout: "state", stderr: "" }), /not an absolute path/);
  assert.throws(() => stateDirFrom({ status: 0, stdout: path.parse(process.cwd()).root, stderr: "" }), /outside the temporary folder/);
  assert.throws(() => stateDirFrom({ status: 0, stdout: os.tmpdir(), stderr: "" }), /outside the temporary folder/);
});
