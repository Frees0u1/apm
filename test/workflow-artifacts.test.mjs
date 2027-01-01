import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  assert.ok(calls.some((c) => c.includes("contents/.github/apm/config.yml?ref=release%2F1")), "the new path is asked first");
  assert.ok(!calls.some((c) => c.includes("apm.example.yml")), "the old path is not asked when the new file exists");
  assert.throws(() => readPrInputs({ root: "/nonexistent", gh, sub: "x", bodyFile: "", base: "", usage: "usage text" }), /usage text/);
});

test("artifacts: PR mode asks the old path only on a 404 of the new path; another error stops", () => {
  const yaml = "verification:\n  - name: engine-trace\n    paths: [workflow/lib/broker.mjs]\n    artifact: a\n    command: x\n";
  const make = (failNew) => {
    const calls = [];
    const gh = {
      json: (...args) => {
        calls.push(args.join(" "));
        if (args[0] === "pr") return { body: "", baseRefName: "main" };
        if (args[1].includes("apm/config.yml")) throw Object.assign(new Error("gh failed"), { stderr: failNew });
        return { content: Buffer.from(yaml).toString("base64") };
      },
      list: () => [{ filename: "workflow/lib/broker.mjs" }],
    };
    return { gh, calls };
  };
  const old = make("gh: Not Found (HTTP 404)");
  assert.throws(() => readPrInputs({ root: "/nonexistent", gh: old.gh, sub: "7", bodyFile: "", base: "", usage: "u", withEntries: true }), /old config location/);
  const broken = make("gh: HTTP 500");
  assert.throws(() => readPrInputs({ root: "/nonexistent", gh: broken.gh, sub: "7", bodyFile: "", base: "", usage: "u", withEntries: true }), /gh failed/);
  assert.ok(!broken.calls.some((c) => c.includes("apm.example.yml")), "no fallback after a real error");
  const none = { json: (...a) => { if (a[0] === "pr") return { body: "", baseRefName: "main" }; throw Object.assign(new Error("x"), { stderr: "HTTP 404" }); }, list: () => [] };
  assert.throws(() => readPrInputs({ root: "/nonexistent", gh: none, sub: "7", bodyFile: "", base: "", usage: "u", withEntries: true }), /neither .github\/apm\/config\.yml nor/);
});

test("artifacts: --body-file reads the base ref in the same order with git show", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-art-"));
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: "ignore" });
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), "verification:\n  - name: new-one\n    paths: [a]\n    artifact: a\n    command: x\n");
    fs.writeFileSync(path.join(root, "body.md"), "body");
    git("add", ".");
    git("commit", "-q", "-m", "c");
    const got = readPrInputs({ root, gh: null, sub: "", bodyFile: path.join(root, "body.md"), base: "HEAD", usage: "u", withEntries: true });
    assert.equal(got.verification[0].name, "new-one");
    git("mv", ".github/apm/config.yml", ".github/apm.example.yml");
    git("commit", "-q", "-m", "old");
    assert.throws(() => readPrInputs({ root, gh: null, sub: "", bodyFile: path.join(root, "body.md"), base: "HEAD", usage: "u", withEntries: true }), /old config location/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("artifacts: sections are found by heading or bold line only", () => {
  const m = parseVerificationSections("plain Verification: screenshots\ntext\n## Verification: trace\nbody\n");
  assert.deepEqual([...m.keys()], ["trace"]);
});

test("prototype examples in fences and ordinary HTML pointers are not references", () => {
  const examples = "```yaml\n  prototype: true\n```\n~~~~\nPrototype: preview a/r1\n~~~\nPrototype: bad\n~~~~";
  assert.deepEqual(missingArtifacts([], [], examples + "\nPrototype: see docs/design/x.html"), []);
  assert.match(missingArtifacts([], [], examples, { design: true })[0], /needs/);
  assert.match(missingArtifacts([], [], examples + "\nPrototype: bad", { design: true })[0], /Invalid Prototype/);
});

test("an ordinary PR ignores every Prototype: line (#2779)", () => {
  for (const value of ["https://example.com/x", "docs/x.html", "bad", "preview a/r0", "preview a/r1 extra", "see docs/design/x.html"]) {
    assert.deepEqual(missingArtifacts([], [], "Prototype: " + value), [], value);
  }
  assert.match(missingArtifacts([], [], "Prototype: https://example.com/x\nCapture: invalid")[0], /Capture:/);
});

test("design drafts accept either reference and check both when present", () => {
  const prototype = "- **pRoToTyPe:** preview_1\tpr-42/r2";
  const capture = "Capture: none. Figma not set up";
  const check = (body, design = true) => missingArtifacts([], [], body, { design });
  for (const body of [prototype, capture, prototype + "\n" + capture, capture + "\n" + prototype]) {
    assert.deepEqual(check(body), []);
  }
  assert.match(check("")[0], /Capture:.*Prototype:/);
  for (const design of [true, false]) {
    assert.match(check(prototype + "\nCapture: invalid", design)[0], /Capture:/);
  }
  for (const value of ["", "preview", "\npreview a/r1", "preview\na/r1", "preview a/r1 extra",
    "https://example.org a/r1", "preview https://example.org/r1", "-bad a/r1", "preview _a/r1",
    "preview a/r0", "preview a/r01", "preview a/R1", "preview a/r-1"]) {
    const invalid = "Prototype: " + value;
    assert.match(check(invalid)[0], /Prototype:/);
    assert.match(check(capture + "\n" + invalid)[0], /Prototype:/);
    assert.match(check(prototype + "\n" + invalid)[0], /Prototype:/);
  }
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
