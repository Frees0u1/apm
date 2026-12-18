import { test } from "node:test";
import assert from "node:assert/strict";
import { readPrInputs } from "../workflow/lib/prbody.mjs";
import { missingArtifacts, parseVerificationSections } from "../workflow/lib/artifacts.mjs";

const ENTRIES = [
  { name: "screenshots", paths: ["client/**"], artifact: "a", command: "x" },
  { name: "engine-trace", paths: ["workflow/lib/engine/**", "workflow/lib/broker.mjs"], artifact: "a", command: "x" },
];

test("artifacts: a PR touching engine paths without its section fails, with it passes (#611)", () => {
  const files = ["workflow/lib/engine/tick.mjs", "README.md"];
  const missing = missingArtifacts(ENTRIES, files, "## Summary\nsomething\n");
  assert.equal(missing.length, 1);
  assert.match(missing[0], /Verification: engine-trace is missing/);
  assert.deepEqual(missingArtifacts(ENTRIES, files, "## Verification: engine-trace\n\ntrace.diff is empty\n"), []);
});

test("artifacts: a PR touching no entry's paths passes", () => {
  assert.deepEqual(missingArtifacts(ENTRIES, ["docs/x.md"], ""), []);
  assert.deepEqual(missingArtifacts([], ["client/a.tsx"], ""), []);
});

test("artifacts: an empty section is missing content, quoted failure output counts, a bold line works", () => {
  const files = ["client/a.tsx"];
  assert.match(missingArtifacts(ENTRIES, files, "## Verification: screenshots\n\n## Next\ntext")[0], /is empty/);
  assert.deepEqual(missingArtifacts(ENTRIES, files, "**Verification: screenshots**\n```\nnpm run screenshots: Chrome not found\n```\n"), []);
  assert.deepEqual(missingArtifacts(ENTRIES, files, "### verification: Screenshots\nBefore/After\n"), []);
});

test("artifacts: a sub-heading or bold label inside the section is content; the next same-level heading ends it", () => {
  const files = ["client/a.tsx"];
  assert.deepEqual(missingArtifacts(ENTRIES, files, "## Verification: screenshots\n### Before\nimg\n### After\nimg\n## Next\n"), []);
  assert.deepEqual(missingArtifacts(ENTRIES, files, "**Verification: screenshots**\n**Before**\nimg\n"), []);
  assert.match(missingArtifacts(ENTRIES, files, "## Verification: screenshots\n## Next\ntext\n")[0], /is empty/);
  assert.match(missingArtifacts(ENTRIES, files, "## Verification: screenshots\n## Verification: other\ntext\n")[0], /is empty/);
});

test("artifacts: each entry needs its own section", () => {
  const files = ["client/a.tsx", "workflow/lib/broker.mjs"];
  const body = "## Verification: screenshots\nimg\n";
  const missing = missingArtifacts(ENTRIES, files, body);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /engine-trace/);
});

test("artifacts: an unnamed base entry that matches is a problem", () => {
  const missing = missingArtifacts([{ paths: ["client/**"], artifact: "a", command: "x" }], ["client/a.tsx"], "");
  assert.equal(missing.length, 1);
  assert.match(missing[0], /has no name/);
});

test("artifacts: PR mode reads the paged file list and the base branch's config from GitHub, never a local ref", () => {
  const calls = [];
  const yaml = "verification:\n  - name: engine-trace\n    paths: [workflow/lib/broker.mjs]\n    artifact: a\n    command: x\n";
  const gh = {
    json: (...args) => {
      calls.push(args.join(" "));
      return args[0] === "pr" ? { body: "", baseRefName: "release/1" } : { content: Buffer.from(yaml).toString("base64") };
    },
    list: (p) => {
      calls.push(p);
      return [...Array.from({ length: 120 }, (_, i) => ({ filename: `f${i}.txt` })), { filename: "workflow/lib/broker.mjs" }];
    },
  };
  const got = readPrInputs({ root: "/nonexistent", gh, sub: "7", bodyFile: "", base: "", usage: "u", withEntries: true });
  assert.equal(got.files.length, 121, "every page of the file list");
  assert.deepEqual(missingArtifacts(got.verification, got.files, got.body).length, 1);
  assert.ok(calls.some((c) => c.includes("pulls/7/files")));
  assert.ok(calls.some((c) => c.includes("contents/.github/apm.example.yml?ref=release%2F1")));
  assert.throws(() => readPrInputs({ root: "/nonexistent", gh, sub: "x", bodyFile: "", base: "", usage: "usage text" }), /usage text/);
});

test("artifacts: sections are found by heading or bold line only", () => {
  const m = parseVerificationSections("plain Verification: screenshots\ntext\n## Verification: trace\nbody\n");
  assert.deepEqual([...m.keys()], ["trace"]);
});

test("captureProblems: the #965 wording and a missing line fail a design draft; the spec's own lines pass (#979)", () => {
  const design = { design: true };
  const miss = (body, opts) => missingArtifacts([], [], body, opts);
  assert.equal(miss("## Design\nno line\n", design).length, 1);
  assert.match(miss("Capture: none. I did not make a Figma link; review from the screenshots above.", design)[0], /names no path tried/);
  assert.equal(miss("Capture: none. I did not make a Figma link").length, 1, "a Capture line is checked without --design");
  assert.equal(miss("Capture: none. generate_figma_design is not in the tool list.", design).length, 1);
  assert.equal(miss("Capture: maybe later", design).length, 1);
  assert.equal(miss("Capture: none. I did not capture it; no Figma link.", design).length, 1, "the words capture and no Figma name no path");
  for (const line of [
    "Capture: https://www.figma.com/design/AbC123/name?node-id=1-3",
    "Capture: none. HTML import (send_code_to_figma) of docs/design/redesign.html failed: upload refused; review from the screenshots above.",
    'Capture: none. HTML import (send_code_to_figma) of the kept build failed: <error>',
    "Capture: none. Figma MCP server not set up on this machine; review from the screenshots above.",
  ]) assert.deepEqual(miss(`## Design\n${line}\n`, design), [], line);
});

test("captureProblems: a body without a Capture line and no --design gets no new problem (#979)", () => {
  assert.deepEqual(missingArtifacts(ENTRIES, ["docs/x.md"], "## Summary\nplain PR\n"), []);
});
