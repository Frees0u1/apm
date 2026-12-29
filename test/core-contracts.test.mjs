import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import enCatalog from "../shared/i18n/catalogs/en.mjs";
import zhCatalog from "../shared/i18n/catalogs/zh-CN.mjs";
import {
  CONTRACT_MARK,
  CORE_CONTRACT_FILES,
  contractChanges,
  extractContractTests,
} from "../workflow/lib/core-contracts.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { buildSupervisorInbox, SUPERVISOR_FAILED_NOTES } from "../workflow/lib/engine/supervisor-status.mjs";
import { approvePrGated } from "../workflow/lib/supervisor-gates.mjs";
import { bindAuthorizedAgent, setMode } from "../workflow/lib/supervisor-mode.mjs";

const T0 = Date.parse("2026-06-01T12:00:00Z");
const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);

function setupApproveEnv(t, { pr = 42, head = HEAD } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-core-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  bindAuthorizedAgent(dir, "sup-agent-1", { now: T0 + 10 });
  const st = stateOf(dir);
  st.snapshot.set({ v: 1, defaultBranch: "main", issues: [], prs: [{ number: pr, title: "Test PR" }] });
  createRun(st, {
    v: 2,
    run: "ver-42",
    role: "verifier",
    state: "recorded",
    ref: { issue: 10, pr },
    targetHead: head,
    times: { admitted: new Date(T0 + 100).toISOString() },
    result: { status: "pass", head },
  }, T0 + 100);
  return { dir, st, agentId: "sup-agent-1", pr, head };
}

function makeGh({ head = HEAD, mergeBase = MERGE_BASE, files = [], changedFiles = null, baseContents = {}, headContents = {}, calls = [] } = {}) {
  return (args) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        headRefOid: head,
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        reviewDecision: "REVIEW_REQUIRED",
        labels: [],
        author: { login: "bob" },
        changedFiles: changedFiles ?? files.length,
      });
    }
    if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) return "";
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]);
    if (args[0] === "api" && String(args[1]).includes("/files")) {
      return typeof files === "function" ? files(args) : JSON.stringify(files);
    }
    if (args[0] === "api" && String(args[1]).includes("/compare/")) {
      return typeof mergeBase === "function" ? mergeBase(args) : mergeBase;
    }
    if (args[0] === "api" && args.includes("Accept: application/vnd.github.raw")) {
      const url = String(args.at(-1));
      const m = /\/contents\/(.+)\?ref=([a-f0-9]+)$/.exec(url);
      if (!m) throw new Error(`unexpected contents url: ${url}`);
      const filePath = m[1].split("/").map(decodeURIComponent).join("/");
      const ref = m[2];
      const table = ref === head ? headContents : baseContents;
      if (typeof table === "function") return table(filePath, ref);
      if (!Object.hasOwn(table, filePath)) throw new Error(`404 Not Found: ${filePath}@${ref}`);
      return table[filePath];
    }
    if (args[0] === "api" && args.includes("POST")) return JSON.stringify({ id: 9001 });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
}

test("contract: core-contracts exports CONTRACT_MARK and CORE_CONTRACT_FILES including itself", () => {
  assert.equal(CONTRACT_MARK, "contract: ");
  for (const file of [
    "workflow/lib/manifest.mjs",
    "workflow/lib/policy.mjs",
    "workflow/lib/engine/supervisor-agent.mjs",
    "workflow/lib/supervisor-gates.mjs",
    "workflow/lib/core-contracts.mjs",
  ]) {
    assert.ok(CORE_CONTRACT_FILES.includes(file), `missing ${file}`);
  }
  assert.equal(Object.isFrozen(CORE_CONTRACT_FILES), true);
});

test("extractContractTests handles regexes, template literals, comments, and ignores non-top-level calls", () => {
  const src = `
// test("contract: commented out", () => {});
/* test("contract: block comment", () => {}); */
function helper() {
  test("contract: nested in function", () => {});
  obj.test("contract: method call", () => {});
}
test("normal test", () => {
  assert.match("x", /\\)/);
});
test("contract: regex and template", () => {
  const re = /[(]foo\\)/;
  const s = \`hello \${(() => { return "a)b"; })()} world\`;
  assert.ok(re && s);
});
`;
  const blocks = extractContractTests(src);
  assert.deepEqual([...blocks.keys()], ["contract: regex and template"]);
  assert.equal(blocks.get("contract: regex and template").length, 1);
  assert.match(blocks.get("contract: regex and template")[0], /assert\.ok\(re && s\);\n\}\)$/);
});

test("contractChanges detects modified/removed/renamed contract files and tests, and allows new contract tests", () => {
  const baseA = `
test("contract: keep rights", () => {
  assert.equal(1, 1);
});
test("regular test", () => {
  assert.equal(2, 2);
});
`;
  // Only a new contract test + edit to a regular test -> no change.
  const headAddedOnly = `
test("contract: keep rights", () => {
  assert.equal(1, 1);
});
test("regular test", () => {
  assert.equal(2, 3);
});
test("contract: brand new contract", () => {
  assert.equal(3, 3);
});
`;
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/a.test.mjs", status: "modified" }],
      baseText: { "test/a.test.mjs": baseA },
      headText: { "test/a.test.mjs": headAddedOnly },
    }),
    [],
  );

  // Rewritten assertion -> detected.
  const headRewritten = baseA.replace("assert.equal(1, 1);", "assert.equal(1, 2);");
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/a.test.mjs", status: "modified" }],
      baseText: { "test/a.test.mjs": baseA },
      headText: { "test/a.test.mjs": headRewritten },
    }),
    [{ kind: "test", file: "test/a.test.mjs", name: "contract: keep rights" }],
  );

  // Bypass via test.skip -> detected.
  const headSkipped = baseA.replace('test("contract: keep rights"', 'test.skip("contract: keep rights"');
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/a.test.mjs", status: "modified" }],
      baseText: { "test/a.test.mjs": baseA },
      headText: { "test/a.test.mjs": headSkipped },
    }),
    [{ kind: "test", file: "test/a.test.mjs", name: "contract: keep rights" }],
  );

  // Renamed test file -> counts as removed at head.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/b.test.mjs", previous_filename: "test/a.test.mjs", status: "renamed" }],
      baseText: { "test/a.test.mjs": baseA },
      headText: { "test/b.test.mjs": baseA },
    }),
    [{ kind: "test", file: "test/a.test.mjs", name: "contract: keep rights" }],
  );

  // Core contract file renamed away -> detected via previous_filename.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "workflow/lib/manifest-new.mjs", previous_filename: "workflow/lib/manifest.mjs", status: "renamed" }],
    }),
    [{ kind: "file", file: "workflow/lib/manifest.mjs", name: "workflow/lib/manifest.mjs" }],
  );
});

test("approvePrGated refuses rewritten contract assertion, removed/renamed contract test, manifest change, and unreadable or truncated file list", (t) => {
  const { dir, st, agentId, pr, head } = setupApproveEnv(t);
  const baseTest = `test("contract: autopilot gate", () => {\n  assert.equal("allow", "allow");\n});\n`;

  // 1. Rewritten contract assertion -> refused with core-contract, naming file and test.
  const calls1 = [];
  const ghRewritten = makeGh({
    files: [{ filename: "test/example.test.mjs", status: "modified" }],
    baseContents: { "test/example.test.mjs": baseTest },
    headContents: { "test/example.test.mjs": baseTest.replace('"allow", "allow"', '"allow", "deny"') },
    calls: calls1,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghRewritten, now: T0 + 200 }),
    (err) => err.gateCode === "core-contract" && /test\/example\.test\.mjs/.test(err.message) && /contract: autopilot gate/.test(err.message),
  );
  assert.ok(!calls1.some((a) => a.includes("event=APPROVE")));
  // Verify merge base (not base tip) was fetched from contents API.
  assert.ok(calls1.some((a) => a.includes(`repos/Frees0u1/apm/contents/test/example.test.mjs?ref=${MERGE_BASE}`) || String(a.at(-1)).endsWith(`?ref=${MERGE_BASE}`)));

  // Outcome & card note in en and zh-CN (AC-3).
  const outcome = st.doc("supervisor").get()?.outcomes?.[`pr:${pr}:${head}`];
  assert.equal(outcome?.code, "core-contract");
  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc: st.doc("supervisor").get(), now: T0 + 300 });
  const card = inbox.byKey[`pr:${pr}:${head}`];
  assert.equal(card.state, "failed");
  assert.equal(card.note, SUPERVISOR_FAILED_NOTES["core-contract"]);
  assert.deepEqual(card.noteMsg, { key: "kit.forYou.supervisor.approveFailed.core-contract" });
  assert.match(card.details, /contract: autopilot gate/);
  assert.equal(enCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"], SUPERVISOR_FAILED_NOTES["core-contract"]);
  assert.ok(typeof zhCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"] === "string" && zhCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"].length > 0);

  // 2. Removed or renamed contract test -> refused with core-contract.
  const ghRenamed = makeGh({
    files: [{ filename: "test/example.test.mjs", status: "modified" }],
    baseContents: { "test/example.test.mjs": baseTest },
    headContents: { "test/example.test.mjs": baseTest.replace("contract: autopilot gate", "autopilot gate") },
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghRenamed, now: T0 + 400 }),
    (err) => err.gateCode === "core-contract" && /contract: autopilot gate/.test(err.message),
  );

  // 3. Change to a role entry in workflow/lib/manifest.mjs (NDJSON --paginate --jq @json format) -> refused with core-contract.
  const ghManifest = makeGh({
    files: () => [
      JSON.stringify({ filename: "README.md", status: "modified", previous_filename: null }),
      JSON.stringify({ filename: "workflow/lib/manifest.mjs", status: "modified", previous_filename: null }),
    ].join("\n"),
    changedFiles: 2,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghManifest, now: T0 + 500 }),
    (err) => err.gateCode === "core-contract" && /workflow\/lib\/manifest\.mjs/.test(err.message),
  );

  // 4. Unreadable file list -> fails closed with core-contract.
  const callsFail = [];
  const ghUnreadable = makeGh({
    files: () => { throw new Error("API 502"); },
    calls: callsFail,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghUnreadable, now: T0 + 600 }),
    (err) => err.gateCode === "core-contract" && /file list could not be read/.test(err.message),
  );
  assert.ok(!callsFail.some((a) => a.includes("event=APPROVE")));

  // 5. Truncated file list (changedFiles > files.length) -> fails closed with core-contract.
  const ghTruncated = makeGh({
    files: [{ filename: "README.md", status: "modified" }],
    changedFiles: 5,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghTruncated, now: T0 + 700 }),
    (err) => err.gateCode === "core-contract" && /truncated/.test(err.message),
  );

  // 6. Unreadable merge base or file content -> fails closed with core-contract.
  const ghBadBase = makeGh({
    files: [{ filename: "test/example.test.mjs", status: "modified" }],
    mergeBase: () => { throw new Error("compare failed"); },
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghBadBase, now: T0 + 800 }),
    (err) => err.gateCode === "core-contract" && /merge base could not be read/.test(err.message),
  );

  // 7. New contract test only (no old assertion changed) -> approved!
  const callsOk = [];
  const ghNewOnly = makeGh({
    files: [{ filename: "test/example.test.mjs", status: "modified" }],
    baseContents: { "test/example.test.mjs": baseTest },
    headContents: { "test/example.test.mjs": `${baseTest}\ntest("contract: extra guard", () => {\n  assert.ok(true);\n});\n` },
    calls: callsOk,
  });
  const approved = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], reason: "clean", paseoAgentId: agentId, ghExec: ghNewOnly, now: T0 + 900 });
  assert.equal(approved.pr, pr);
  assert.equal(approved.head, head);
  assert.ok(callsOk.some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));
});
