// Text fields in the board stay uncontrolled. Inside a sheet (a host Modal) a controlled `value` arrives a render late
// and overwrites newer typing: IME composition disappears and the caret jumps (issue #55). Use `defaultValue` and
// remount with a new `key` to reset a field.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const files = [
  "index.client.tsx",
  ...readdirSync(join(root, "client")).filter((f) => f.endsWith(".tsx")).map((f) => join("client", f)),
];

test("no TextInput in the client passes a controlled value", () => {
  let seen = 0;
  for (const file of files) {
    const src = readFileSync(join(root, file), "utf8");
    for (let i = src.indexOf("<TextInput"); i !== -1; i = src.indexOf("<TextInput", i + 1)) {
      const end = src.indexOf("/>", i);
      assert.notEqual(end, -1, `${file}: TextInput without a self-closing end`);
      const tag = src.slice(i, end);
      seen++;
      assert.doesNotMatch(tag, /[\s{]value=\{/, `${file}: TextInput with a controlled value; use defaultValue and a key`);
    }
  }
  assert.ok(seen > 0, "found no TextInput to check");
});
