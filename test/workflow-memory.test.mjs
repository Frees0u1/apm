import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConfig } from "../workflow/lib/config.mjs";
import { cliCopiesCheck, memoryCheck, probeRun } from "../workflow/lib/doctor.mjs";
import { proposePrune, applyPrune, addEntry, checkMemory, collectMemoryFile, collectProposals, extractProposals, MAX_LINES, TEMPLATE, verifierProposals } from "../workflow/lib/memory.mjs";


test("memory: repeat citations match both parts and stay stable on retry", () => {
  const text = "- 2026-12-31: X (PR #2697, same rule as PR #2671)";
  for (const target of [2697, 2671]) {
    const entry = `Y (PR #9, same rule as #${target})`;
    const result = addEntry(text, "checks", entry);
    assert.equal(result.text, text.replace("2697,", "2697, PR #9,"));
    assert.deepEqual(addEntry(result.text, "checks", entry), { text: result.text, added: false });
  }
});

test("memory: ambiguous or incomplete targets keep a separate rule", () => {
  const text = TEMPLATE + "- 2026-01-01: X (PR #892)\n- 2026-01-02: Y (PR #2671)";
  const entry = "Z (PR #2800, same rule as PR #892, #2671)";
  const shared = text.replace("PR #892", "PR #2671");
  assert.equal(addEntry(shared, "checks", "Z (PR #2800, same rule as #2671)").added, true);
  for (const memory of [text, text.replace("PR #892", "PR #1")]) {
    const result = addEntry(memory, "checks", entry);
    assert.equal(result.added, true);
    assert.ok(result.text.includes(entry));
    assert.ok(result.text.endsWith(memory.slice(TEMPLATE.length)));
  }
});

test("memory: a call at the end of a rule stays intact", () => {
  const text = "- 2026-12-01: Never call process.exit().";
  assert.equal(addEntry(text, "checks", "Never call process.exit (PR #9)").text,
    "- 2026-12-01: Never call process.exit() (PR #9).");
});

test("memory: merge sources once on the first matching line", () => {
  const first = "- 2026-01-01: Check locks (PR #3).";
  const text = TEMPLATE + first + "\n- 2026-01-02: Other (PR #4)\n";
  const bare = "- 2026-01-01: Check locks.";
  assert.equal(addEntry(bare, "checks", "Check locks (#3)").text, "- 2026-01-01: Check locks (#3).");
  assert.equal(addEntry(text, "checks", "New (PR #8, same rule as #30)").text.includes("New (PR #8, same rule as #30)"), true);
  const equal = addEntry(text, "checks", "CHECK locks! (PR #3, src/lock.js)");
  assert.equal(equal.text, text.replace("#3)", "#3, src/lock.js)"));
  const entry = "Check order (PR #8, same rule as PR #3)";
  const result = addEntry(equal.text, "checks", entry);
  assert.deepEqual(result.merged, { line: text.split("\n").indexOf(first) + 1, sources: ["PR #8"] });
  assert.equal(result.text, equal.text.replace("lock.js)", "lock.js, PR #8)"));
  assert.deepEqual(addEntry(result.text, "checks", entry), { text: result.text, added: false });
  assert.equal(addEntry(text, "checks", "New (PR #9, same rule as #30)").added, true);
  assert.equal(addEntry(text, "checks", "New (PR #9, same rule as #30, #40)").added, true);
  assert.deepEqual(collectProposals(text, [{ section: "checks", entry }]).merged, [result.merged]);
});

test("prune reasons and approved merge targets", () => {
  const text = TEMPLATE + [
    "Never push", "Do not push", "NEVER PUSH!", "Rule (gone.js)", "Run npm test",
  ].map(rule => `- 2026-06-01: ${rule}\n`).join("") + "- 2025-01-01: old\n";
  const p = proposePrune(text, { today: "2026-07-01", missing: () => true, checks: ["npm test"] });
  assert.deepEqual(p.actions.map(a => a.reason), ["Equivalent rule", "Duplicate", "Missing source gone.js", "Configured check npm test", "Older than three months"]);
  assert.equal(applyPrune(text, p), TEMPLATE + "- 2026-06-01: Never push\n");
  assert.throws(() => applyPrune(text + "\n", p), /Stale/);
  p.actions[0].keep = 1;
  assert.throws(() => applyPrune(text, p), /Invalid/);
});

test("prune oldest entries until both limits pass", () => {
  const text = TEMPLATE + Array.from({ length: 130 }, (_, i) => `- 2026-06-01: ${i} ${"字".repeat(30)}\n`).join("");
  const p = proposePrune(text, { today: "2026-07-01" });
  const next = applyPrune(text, p);
  assert.deepEqual(checkMemory(next), []);
  assert.match(p.actions[0].text, /: 0 /);
  assert.match(p.actions[0].reason, /Oldest/);
  assert.deepEqual(p.projected, { lines: next.split("\n").length, bytes: Buffer.byteLength(next) });
});

test("memory: the template is valid and entries land dated under their section", () => {
  assert.deepEqual(checkMemory(TEMPLATE), []);
  const a = addEntry(TEMPLATE, "pitfalls", "  Quote label   colors (labels.md)", "2026-01-02");
  assert.ok(a.added);
  const b = addEntry(a.text, "pitfalls", "Run the migration twice", "2026-01-03");
  const lines = b.text.split("\n");
  const at = lines.indexOf("## Recurring pitfalls");
  assert.deepEqual(lines.slice(at + 1, at + 3), ["- 2026-01-02: Quote label colors (labels.md)", "- 2026-01-03: Run the migration twice"]);
  assert.equal(lines[at + 3], "");
  assert.equal(lines[at + 4], "## Intentional (not bugs)");
});

test("memory: duplicates are skipped regardless of date, case, punctuation and source", () => {
  const { text } = addEntry(TEMPLATE, "checks", "Run `npm test` (CI).", "2026-01-02");
  assert.equal(addEntry(text, "invariants", "run npm test", "2026-02-01").added, false);
  assert.throws(() => addEntry(text, "lore", "x"), /section must be one of/);
  assert.throws(() => addEntry(text, "checks", "   "), /empty/);
});

test("memory: missing sections and oversize files fail doctor with a fix", () => {
  assert.equal(memoryCheck("m.md", null).ok, false);
  assert.match(memoryCheck("m.md", null).fix, /apm-setup/);
  assert.match(checkMemory("# Verifier memory\n").join(), /missing section "## Invariants"/);
  let big = TEMPLATE;
  for (let i = 0; i < MAX_LINES; i++) big = addEntry(big, "checks", `rule number ${i}`, "2026-01-01").text;
  const r = memoryCheck("m.md", big);
  assert.equal(r.ok, false);
  assert.match(r.fix, /apm-flow memory prune/);
  assert.match(r.detail, /prune to at most/);
});

test("config: memory path, approve command and board keys are validated", () => {
  const base = "maintainers: [alice]\nlabels: []\n";
  const { config } = parseConfig(base);
  assert.equal(config.verifierMemory, ".github/apm/verifier-memory.md");
  assert.equal(config.approveCommand, "/approve");
  assert.equal(config.board.unblockTo, "Ready");
  const { errors } = parseConfig(`${base}verifierMemory: /etc/x.md\napproveCommand: "lgtm please"\nboard: {verdictPattern: "(", blockedTemplate: "no marker"}\n`);
  for (const key of ["verifierMemory", "approveCommand", "board.verdictPattern", "board.blockedTemplate"]) assert.ok(errors.some((e) => e.startsWith(key)), key);
});

test("memory: verifier proposals are read from the Memory section only, known sections only", () => {
  const report = "### Blocking\n- pitfalls: not a proposal\n\n### Memory\n- pitfalls: Quote YAML colors (PR #4)\n- lore: ignored\n  - checks:   Run tsc (CI)\n\n```apm-report\n{}\n```\n- pitfalls: after the block";
  assert.deepEqual(extractProposals(report), [{ section: "pitfalls", entry: "Quote YAML colors (PR #4)" }, { section: "checks", entry: "Run tsc (CI)" }]);
  assert.deepEqual(extractProposals("no memory here"), []);
});

test("memory: a Memory heading inside a fenced quote is not the verifier's section", () => {
  const quote = "Quoted PR body:\n```md\n### Memory\n- pitfalls: quoted lesson\n```\n";
  assert.deepEqual(extractProposals(quote), []);
  assert.deepEqual(extractProposals(`${quote}\n### Memory\n- checks: real lesson`), [{ section: "checks", entry: "real lesson" }]);
});

test("memory: collectMemoryFile and verifierProposals accept only a parsed verifier report's Memory section before the block", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-mem-"));
  const rel = ".github/apm/verifier-memory.md";
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, TEMPLATE);
  const config = { root, verifierMemory: rel, maintainers: ["alice"], identity: "human" };
  const head = "a".repeat(40);
  const comment = (details, report, at, after = "") => ({
    body: `<!-- apm:report -->\n${details}\n\n\`\`\`apm-report\n${typeof report === "string" ? report : JSON.stringify(report)}\n\`\`\`${after}`,
    login: "alice",
    bot: false,
    at,
  });
  const impl = comment(
    "### Memory\n- pitfalls: From implementer (PR #1)",
    { v: 1, role: "implementer", issue: 1, pr: 2, status: "awaiting-approval", next: "verify", needs: null, summary: "ready" },
    "2026-12-22T10:02:00Z",
  );
  const verifier = comment(
    "### Memory\n- pitfalls: From verifier (PR #2)",
    { v: 1, role: "verifier", issue: 1, pr: 2, status: "pass", next: "maintainer", needs: null, summary: "ok", head },
    "2026-12-22T10:01:00Z",
    "\n\n### Memory\n- pitfalls: After block (PR #2)",
  );
  const invalid = comment(
    "### Memory\n- pitfalls: From invalid block (PR #2)",
    '{"role":"verifier", broken',
    "2026-12-22T10:03:00Z",
  );

  try {
    // A newer trusted implementer report alone adds nothing.
    assert.deepEqual(collectMemoryFile(config, [impl]), { added: 0 });
    assert.equal(fs.readFileSync(file, "utf8"), TEMPLATE);

    // An invalid block that names role verifier adds nothing.
    assert.deepEqual(collectMemoryFile(config, [invalid]), { added: 0 });
    assert.equal(fs.readFileSync(file, "utf8"), TEMPLATE);

    // A comment with ### Memory only after the block adds nothing.
    const afterOnly = comment(
      "Summary only.",
      { v: 1, role: "verifier", issue: 1, pr: 2, status: "pass", next: "maintainer", needs: null, summary: "ok", head },
      "2026-12-22T10:01:00Z",
      "\n\n### Memory\n- pitfalls: After block only (PR #2)",
    );
    assert.deepEqual(verifierProposals([afterOnly], config), []);

    // A trusted verifier report adds its lessons even when a newer implementer report and invalid block follow.
    // Lessons placed after the last apm-report block are ignored.
    assert.deepEqual(collectMemoryFile(config, [verifier, impl, invalid]), { added: 1 });
    const saved = fs.readFileSync(file, "utf8");
    assert.match(saved, /From verifier \(PR #2\)/);
    assert.doesNotMatch(saved, /From implementer/);
    const repeat = { ...verifier, body: verifier.body.replace("From verifier (PR #2)", "From verifier (PR #7)") };
    assert.deepEqual(collectMemoryFile(config, [repeat]), { added: 0, merged: 1 });
    assert.match(fs.readFileSync(file, "utf8"), /From verifier \(PR #2, PR #7\)/);
    assert.doesNotMatch(saved, /From invalid block/);
    assert.doesNotMatch(saved, /After block/);

    // collectProposals accepts the proposal list directly.
    const direct = collectProposals(TEMPLATE, [{ section: "checks", entry: "Run lint (CI)" }]);
    assert.equal(direct.added.length, 1);
    assert.match(direct.text, /Run lint \(CI\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor: more than one apm-flow on PATH is a warning, symlinks to one copy are not", () => {
  const real = { "/a/bin/apm-flow": "/a/lib/apm/bin/apm-flow.mjs", "/b/bin/apm-flow": "/b/lib/apm/bin/apm-flow.mjs", "/c/apm-flow": "/a/lib/apm/bin/apm-flow.mjs" };
  const rp = (f) => real[f];
  assert.equal(cliCopiesCheck(["/a/bin/apm-flow", "/c/apm-flow", ""], rp).ok, true);
  const two = cliCopiesCheck(["/a/bin/apm-flow", "/b/bin/apm-flow"], rp);
  assert.equal(two.ok, false);
  assert.equal(two.level, "warn");
  assert.match(two.detail, /2 apm-flow installs on PATH/);
  assert.equal(cliCopiesCheck([], rp).ok, true);
  // A dangling symlink cannot be resolved and counts by its own path.
  const dangling = cliCopiesCheck(["/a/bin/apm-flow", "/gone/apm-flow"], (f) => {
    if (!real[f]) throw new Error("ENOENT");
    return real[f];
  });
  assert.match(dangling.detail, /\/gone\/apm-flow/);
});

test("doctor: probes run in a scratch home so agent sandboxes cannot fail them on log writes", () => {
  const blocked = fs.mkdtempSync(path.join(os.tmpdir(), "apm-blocked-"));
  fs.chmodSync(blocked, 0o555);
  const prev = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = blocked;
  try {
    const r = probeRun("sh", ["-c", 'mkdir -p "$XDG_DATA_HOME/probe" && echo probed']);
    assert.equal(r.ok, true);
    assert.equal(r.out, "probed");
    // A binary that really fails still fails: the scratch home does not skip the check.
    assert.equal(probeRun("sh", ["-c", "exit 3"]).ok, false);
  } finally {
    if (prev === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prev;
    fs.chmodSync(blocked, 0o755);
    fs.rmSync(blocked, { recursive: true, force: true });
  }
});
