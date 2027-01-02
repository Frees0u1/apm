// The repository rule that allows Before screenshots from a base checkout must allow one command form only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { matches } from "../workflow/lib/rules.mjs";

const config = parse(readFileSync(new URL("../.github/apm/config.yml", import.meta.url), "utf8"));
const rules = config.permissions.rules.implementer;
const unit = (line) => ({ kind: "command", words: line.split(" ") });
const allowed = (line) => rules.some((r) => r.decision === "allow" && matches(r.match, unit(line)));

test("the base-checkout screenshots command is allowed", () => {
  assert.equal(rules.length, 1);
  assert.ok(allowed("npm --prefix .apm/tmp/base-tree run screenshots -- --views settings-add --out .apm/tmp/before"));
});

test("other npm commands and other directories are not allowed by the rule", () => {
  for (const line of [
    "npm --prefix .apm/tmp/base-tree run build",
    "npm --prefix .apm/tmp/base-tree install foo run screenshots -- x",
    "npm --prefix .apm/tmp/base-tree run build -- run screenshots -- x",
    "npm --prefix .apm/tmp/../.. run screenshots -- x",
    "npm --prefix .apm/tmp/other run screenshots -- x",
  ]) {
    assert.equal(allowed(line), false, line);
  }
});

test("the screenshots verification text names the base-checkout route", () => {
  const entry = config.verification.find((v) => v.name === "screenshots");
  assert.match(entry.artifact, /npm --prefix \.apm\/tmp\/base-tree run screenshots -- --out \.apm\/tmp\/before/);
});
