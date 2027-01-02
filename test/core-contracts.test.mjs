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
  extractContractTestsFallback,
} from "../workflow/lib/core-contracts.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { buildSupervisorInbox, SUPERVISOR_FAILED_NOTES } from "../workflow/lib/engine/supervisor-status.mjs";
import { approvePrGated } from "../workflow/lib/supervisor-gates.mjs";
import { bindAuthorizedAgent, setMode } from "../workflow/lib/supervisor-mode.mjs";

const T0 = Date.parse("2026-06-01T12:00:00Z");
const HEAD = "a".repeat(40);
const BASE_OID = "9".repeat(40);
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

function makeGh({
  head = HEAD,
  baseOid = BASE_OID,
  recheckView = null,
  mergeBase = MERGE_BASE,
  files = [],
  changedFiles = undefined,
  omitChangedFiles = false,
  baseContents = {},
  headContents = {},
  calls = [],
} = {}) {
  let viewCount = 0;
  return (args) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") {
      viewCount++;
      if (viewCount > 1 && recheckView) {
        return typeof recheckView === "function" ? recheckView(args) : JSON.stringify(recheckView);
      }
      const viewObj = {
        state: "OPEN",
        headRefOid: head,
        baseRefOid: baseOid,
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        mergeable: "MERGEABLE",
        reviewDecision: "REVIEW_REQUIRED",
        labels: [],
        author: { login: "bob" },
      };
      if (!omitChangedFiles) {
        viewObj.changedFiles = changedFiles !== undefined ? changedFiles : (Array.isArray(files) ? files.length : 0);
      }
      return JSON.stringify(viewObj);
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

test("contractChanges reports the host-side capture runner scripts but not the browser sources (#2513)", () => {
  for (const status of ["added", "modified", "removed"]) {
    assert.deepEqual(
      contractChanges({ files: [{ filename: "scripts/screenshots/x.mjs", status }] }),
      [{ kind: "file", file: "scripts/screenshots/x.mjs", name: "scripts/screenshots/x.mjs" }],
    );
  }
  assert.deepEqual(
    contractChanges({ files: [{ filename: "scripts/screenshots/y.mjs", previous_filename: "scripts/screenshots/x.mjs", status: "renamed" }] }).map((c) => c.file),
    ["scripts/screenshots/x.mjs", "scripts/screenshots/y.mjs"],
  );
  for (const filename of ["scripts/screenshots/frames.json", "scripts/screenshots/harness.tsx", "scripts/screenshots/fixtures.ts", "scripts/screenshots/sub/x.mjs", "client/app.mjs"]) {
    assert.deepEqual(contractChanges({ files: [{ filename, status: "modified" }] }), [], filename);
  }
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
    (err) => err.gateCode === "core-contract" && /count mismatch/.test(err.message),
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
  assert.ok(callsOk.some((a) => a[0] === "api" && String(a[1]).includes(`/compare/${BASE_OID}...${head}`)), "compare uses verified baseRefOid");
});

test("#2829: approvePrGated approves a frames.json-only PR and refuses runner script edits with core-contract", (t) => {
  const { dir, agentId, pr, head } = setupApproveEnv(t, { pr: 44 });

  // Changing only scripts/screenshots/frames.json is not a core contract change -> approved.
  const callsFrames = [];
  const ghFramesOnly = makeGh({
    files: [{ filename: "scripts/screenshots/frames.json", status: "modified" }],
    calls: callsFrames,
  });
  const approved = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], reason: "new frame", paseoAgentId: agentId, ghExec: ghFramesOnly, now: T0 + 200 });
  assert.equal(approved.pr, pr);
  assert.equal(approved.head, head);
  assert.ok(callsFrames.some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));

  // Changing scripts/screenshots/run.mjs or scripts/screenshots/frames.mjs -> refused with core-contract.
  for (const runnerFile of ["scripts/screenshots/run.mjs", "scripts/screenshots/frames.mjs"]) {
    const callsRunner = [];
    const ghRunner = makeGh({
      files: [{ filename: runnerFile, status: "modified" }],
      calls: callsRunner,
    });
    assert.throws(
      () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghRunner, now: T0 + 300 }),
      (err) => err.gateCode === "core-contract" && err.message.includes(runnerFile),
      runnerFile,
    );
    assert.ok(!callsRunner.some((a) => a.includes("event=APPROVE")));
  }
});

test("reviewer findings #1-#5: head/base race, missing/duplicate changedFiles, invalid status, undefined content, and regex after if-condition", (t) => {
  const { dir, agentId, pr, head } = setupApproveEnv(t, { pr: 43 });

  // Head moves between initial view and file list read -> refused, no APPROVE posted.
  const callsRace = [];
  const ghHeadMoved = makeGh({
    files: [{ filename: "README.md", status: "modified" }],
    recheckView: { headRefOid: "c".repeat(40), baseRefOid: BASE_OID },
    calls: callsRace,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghHeadMoved, now: T0 + 1000 }),
    (err) => err.gateCode === "core-contract" && /head moved during check/.test(err.message),
  );
  assert.ok(!callsRace.some((a) => a.includes("event=APPROVE")));

  // Base moves between initial view and file list read -> refused.
  const ghBaseMoved = makeGh({
    files: [{ filename: "README.md", status: "modified" }],
    recheckView: { headRefOid: head, baseRefOid: "d".repeat(40) },
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghBaseMoved, now: T0 + 1010 }),
    (err) => err.gateCode === "core-contract" && /base moved during check/.test(err.message),
  );

  // Missing changedFiles count -> fails closed.
  const ghNoCount = makeGh({
    files: [{ filename: "README.md", status: "modified" }],
    omitChangedFiles: true,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghNoCount, now: T0 + 1020 }),
    (err) => err.gateCode === "core-contract" && /changedFiles count is missing or invalid/.test(err.message),
  );

  // Duplicate filenames: 2 entries for same file vs changedFiles=2 -> fails closed.
  const ghDupNames = makeGh({
    files: [
      { filename: "README.md", status: "modified" },
      { filename: "README.md", status: "modified" },
    ],
    changedFiles: 2,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghDupNames, now: T0 + 1030 }),
    (err) => err.gateCode === "core-contract" && /count mismatch/.test(err.message),
  );

  // Missing or unknown status -> fails closed; rename without previous_filename -> fails closed.
  const ghMissingStatus = makeGh({
    files: [{ filename: "lib/a.mjs" }],
    changedFiles: 1,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghMissingStatus, now: T0 + 1040 }),
    (err) => err.gateCode === "core-contract" && /invalid status/.test(err.message),
  );
  const ghRenameNoPrev = makeGh({
    files: [{ filename: "lib/a.mjs", status: "renamed" }],
    changedFiles: 1,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghRenameNoPrev, now: T0 + 1050 }),
    (err) => err.gateCode === "core-contract" && /no previous_filename/.test(err.message),
  );

  // Undefined content from contents API -> fails closed; explicit "" for empty file succeeds.
  const ghUndefContent = makeGh({
    files: [{ filename: "test/deleted.test.mjs", status: "removed" }],
    baseContents: () => undefined,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghUndefContent, now: T0 + 1060 }),
    (err) => err.gateCode === "core-contract" && /missing content/.test(err.message),
  );
  const ghEmptyFile = makeGh({
    files: [{ filename: "test/empty.test.mjs", status: "removed" }],
    baseContents: { "test/empty.test.mjs": "" },
  });
  const okEmpty = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghEmptyFile, now: T0 + 1070 });
  assert.equal(okEmpty.pr, pr);

  // Regex after `if (ok)` must not hide a following contract test (both TS parser and fallback scanner).
  const regexAfterIf = `
if (ok) /[(]/.test(text);
test("contract: after if regex", () => {
  assert.equal(1, 1);
});
`;
  assert.deepEqual([...extractContractTests(regexAfterIf, "test/re.test.mjs").keys()], ["contract: after if regex"]);
  assert.deepEqual([...extractContractTestsFallback(regexAfterIf).keys()], ["contract: after if regex"]);
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/re.test.mjs", status: "modified" }],
      baseText: { "test/re.test.mjs": regexAfterIf },
      headText: { "test/re.test.mjs": "if (ok) /[(]/.test(text);\n" },
    }),
    [{ kind: "test", file: "test/re.test.mjs", name: "contract: after if regex" }],
  );
});
