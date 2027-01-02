import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import enCatalog from "../shared/i18n/catalogs/en.mjs";
import zhCatalog from "../shared/i18n/catalogs/zh-CN.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import {
  CONTRACT_MARK,
  CORE_CONTRACT_FILES,
  DEFAULT_CORE_CONTRACTS,
  contractChanges,
  extractContractTests,
  extractContractTestsFallback,
  isContractTestFile,
  isCoreContractFile,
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
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const APM_CONFIG = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "apm", "config.yml"), "utf8"));
const APM_CORE = APM_CONFIG.coreContracts;

function initRepoBase(dir, { configText = YAML.stringify({ maintainers: ["alice"], coreContracts: APM_CORE }), branch = "main", record = true, writeConfig = true } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", branch);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  if (writeConfig) {
    fs.mkdirSync(path.join(dir, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".github", "apm", "config.yml"), configText);
    git("add", ".github/apm/config.yml");
  } else {
    fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
    git("add", "README.md");
  }
  git("commit", "-m", "base commit");
  const sha = git("rev-parse", "HEAD");
  if (record) writeRepoBase(dir, { branch, sha });
  return { sha, git };
}

function setupApproveEnv(t, { pr = 42, head = HEAD, repoBase = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-core-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { sha: baseSha, git } = initRepoBase(dir, repoBase);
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
  return { dir, st, agentId: "sup-agent-1", pr, head, baseSha, git };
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

test("contract: core-contracts exports CONTRACT_MARK and empty kit defaults while APM config declares its own lists", () => {
  assert.equal(CONTRACT_MARK, "contract: ");
  assert.deepEqual(CORE_CONTRACT_FILES, []);
  assert.equal(Object.isFrozen(CORE_CONTRACT_FILES), true);
  assert.deepEqual(DEFAULT_CORE_CONTRACTS, { paths: [], tests: [] });
  assert.equal(isCoreContractFile("workflow/lib/manifest.mjs"), false);
  assert.equal(isContractTestFile("test/a.test.mjs"), false);
  for (const file of [
    "workflow/lib/manifest.mjs",
    "workflow/lib/policy.mjs",
    "workflow/lib/engine/supervisor-agent.mjs",
    "workflow/lib/supervisor-gates.mjs",
    "workflow/lib/core-contracts.mjs",
    "scripts/screenshots/*.mjs",
  ]) {
    assert.ok(APM_CORE.paths.includes(file), `APM config missing ${file}`);
  }
  assert.deepEqual(APM_CORE.tests, ["test/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"]);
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
      ...APM_CORE,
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
      ...APM_CORE,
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
      ...APM_CORE,
    }),
    [{ kind: "test", file: "test/a.test.mjs", name: "contract: keep rights" }],
  );

  // Renamed test file -> counts as removed at head.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "test/b.test.mjs", previous_filename: "test/a.test.mjs", status: "renamed" }],
      baseText: { "test/a.test.mjs": baseA },
      headText: { "test/b.test.mjs": baseA },
      ...APM_CORE,
    }),
    [{ kind: "test", file: "test/a.test.mjs", name: "contract: keep rights" }],
  );

  // Core contract file renamed away -> detected via previous_filename.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "workflow/lib/manifest-new.mjs", previous_filename: "workflow/lib/manifest.mjs", status: "renamed" }],
      ...APM_CORE,
    }),
    [{ kind: "file", file: "workflow/lib/manifest.mjs", name: "workflow/lib/manifest.mjs" }],
  );
});

test("contractChanges reports the host-side capture runner scripts but not the browser sources (#2513)", () => {
  for (const status of ["added", "modified", "removed"]) {
    assert.deepEqual(
      contractChanges({ files: [{ filename: "scripts/screenshots/x.mjs", status }], ...APM_CORE }),
      [{ kind: "file", file: "scripts/screenshots/x.mjs", name: "scripts/screenshots/x.mjs" }],
    );
  }
  assert.deepEqual(
    contractChanges({ files: [{ filename: "scripts/screenshots/y.mjs", previous_filename: "scripts/screenshots/x.mjs", status: "renamed" }], ...APM_CORE }).map((c) => c.file),
    ["scripts/screenshots/x.mjs", "scripts/screenshots/y.mjs"],
  );
  for (const filename of ["scripts/screenshots/frames.json", "scripts/screenshots/views.json", "scripts/screenshots/harness.tsx", "scripts/screenshots/fixtures.ts", "scripts/screenshots/sub/x.mjs", "client/app.mjs"]) {
    assert.deepEqual(contractChanges({ files: [{ filename, status: "modified" }], ...APM_CORE }), [], filename);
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

test("#2874: approvePrGated approves a views.json-only PR and refuses a run.mjs or views.mjs change with core-contract", (t) => {
  const { dir, agentId, pr, head } = setupApproveEnv(t, { pr: 45 });

  const callsViews = [];
  const ghViewsOnly = makeGh({
    files: [{ filename: "scripts/screenshots/views.json", status: "modified" }],
    calls: callsViews,
  });
  const approved = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], reason: "new view", paseoAgentId: agentId, ghExec: ghViewsOnly, now: T0 + 200 });
  assert.equal(approved.pr, pr);
  assert.equal(approved.head, head);
  assert.ok(callsViews.some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));

  for (const runnerFile of ["scripts/screenshots/run.mjs", "scripts/screenshots/views.mjs", "scripts/screenshots/frames.mjs"]) {
    const callsRunner = [];
    const ghRunner = makeGh({ files: [{ filename: runnerFile, status: "modified" }], calls: callsRunner });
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
      ...APM_CORE,
    }),
    [{ kind: "test", file: "test/re.test.mjs", name: "contract: after if regex" }],
  );
});

test("#2835 AC-3: approvePrGated reads coreContracts from repo-base commit and fails closed on every trust error", (t) => {
  // 1. PR removes its own protection in working tree and PR head, but recorded repo-base still protects core/auth.ts.
  const { dir, agentId, pr, head } = setupApproveEnv(t, {
    pr: 50,
    repoBase: {
      configText: YAML.stringify({
        maintainers: ["alice"],
        coreContracts: { paths: ["core/auth/**"], tests: ["specs/**/*.spec.ts"] },
      }),
    },
  });
  // Overwrite working-tree config to empty coreContracts (simulating a PR branch trying to remove its own protection).
  fs.writeFileSync(path.join(dir, ".github", "apm", "config.yml"), YAML.stringify({ maintainers: ["alice"], coreContracts: { paths: [], tests: [] } }));
  const callsSelfEdit = [];
  const ghSelfEdit = makeGh({
    files: [
      { filename: ".github/apm/config.yml", status: "modified" },
      { filename: "core/auth/token.ts", status: "modified" },
    ],
    calls: callsSelfEdit,
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghSelfEdit, now: T0 + 200 }),
    (err) => err.gateCode === "core-contract" && err.message.includes("core/auth/token.ts"),
  );
  assert.ok(!callsSelfEdit.some((a) => a.includes("event=APPROVE")));

  // 2. Missing repo-base record -> fails closed with core-contract.
  const missing = setupApproveEnv(t, { pr: 51, repoBase: { record: false } });
  assert.throws(
    () => approvePrGated({ dir: missing.dir, root: missing.dir, pr: missing.pr, head, maintainers: ["alice"], paseoAgentId: missing.agentId, ghExec: makeGh({ files: [] }), now: T0 + 210 }),
    (err) => err.gateCode === "core-contract" && /repo-base.*missing/.test(err.message),
  );

  // 3. Wrong branch in repo-base -> fails closed with core-contract.
  const wrongBranch = setupApproveEnv(t, { pr: 52, repoBase: { branch: "develop" } });
  assert.throws(
    () => approvePrGated({ dir: wrongBranch.dir, root: wrongBranch.dir, pr: wrongBranch.pr, head, maintainers: ["alice"], paseoAgentId: wrongBranch.agentId, ghExec: makeGh({ files: [] }), now: T0 + 220 }),
    (err) => err.gateCode === "core-contract" && /for develop, not main/.test(err.message),
  );

  // 4. Unreadable commit in repo-base -> fails closed with core-contract.
  const badCommit = setupApproveEnv(t, { pr: 53 });
  writeRepoBase(badCommit.dir, { branch: "main", sha: "f".repeat(40) });
  assert.throws(
    () => approvePrGated({ dir: badCommit.dir, root: badCommit.dir, pr: badCommit.pr, head, maintainers: ["alice"], paseoAgentId: badCommit.agentId, ghExec: makeGh({ files: [] }), now: T0 + 230 }),
    (err) => err.gateCode === "core-contract" && /cannot be read/.test(err.message),
  );

  // 5. Missing config file at repo-base -> fails closed with core-contract.
  const noConfig = setupApproveEnv(t, { pr: 54, repoBase: { writeConfig: false } });
  assert.throws(
    () => approvePrGated({ dir: noConfig.dir, root: noConfig.dir, pr: noConfig.pr, head, maintainers: ["alice"], paseoAgentId: noConfig.agentId, ghExec: makeGh({ files: [] }), now: T0 + 240 }),
    (err) => err.gateCode === "core-contract" && /no repository config file/.test(err.message),
  );

  // 6. Invalid config at repo-base (invalid YAML and invalid coreContracts) -> fails closed with core-contract.
  const badYaml = setupApproveEnv(t, { pr: 55, repoBase: { configText: "maintainers: [\n" } });
  assert.throws(
    () => approvePrGated({ dir: badYaml.dir, root: badYaml.dir, pr: badYaml.pr, head, maintainers: ["alice"], paseoAgentId: badYaml.agentId, ghExec: makeGh({ files: [] }), now: T0 + 250 }),
    (err) => err.gateCode === "core-contract" && /not valid YAML/.test(err.message),
  );
  const badSchema = setupApproveEnv(t, { pr: 56, repoBase: { configText: YAML.stringify({ maintainers: ["alice"], coreContracts: { paths: [""] } }) } });
  assert.throws(
    () => approvePrGated({ dir: badSchema.dir, root: badSchema.dir, pr: badSchema.pr, head, maintainers: ["alice"], paseoAgentId: badSchema.agentId, ghExec: makeGh({ files: [] }), now: T0 + 260 }),
    (err) => err.gateCode === "core-contract" && /invalid repository config/.test(err.message),
  );
});

test("#2835 AC-4 & AC-5: custom globs protect renames and tests outside test/; empty paths still enforces configured tests", (t) => {
  const custom = { paths: ["core/auth/**"], tests: ["specs/**/*.spec.ts"] };
  const baseSpec = `test("contract: auth token", () => {\n  assert.equal(1, 1);\n});\n`;

  // Rename into and out of custom path glob protects both sides.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "misc/moved.ts", previous_filename: "core/auth/gate.ts", status: "renamed" }],
      ...custom,
    }),
    [{ kind: "file", file: "core/auth/gate.ts", name: "core/auth/gate.ts" }],
  );
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "core/auth/new-gate.ts", previous_filename: "misc/old.ts", status: "renamed" }],
      ...custom,
    }),
    [{ kind: "file", file: "core/auth/new-gate.ts", name: "core/auth/new-gate.ts" }],
  );

  // Custom test glob outside test/: edit, deletion, and rename are detected; adding a test alone passes.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "specs/auth.spec.ts", status: "modified" }],
      baseText: { "specs/auth.spec.ts": baseSpec },
      headText: { "specs/auth.spec.ts": baseSpec.replace("1, 1", "1, 2") },
      ...custom,
    }),
    [{ kind: "test", file: "specs/auth.spec.ts", name: "contract: auth token" }],
  );
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "specs/auth.spec.ts", status: "removed" }],
      baseText: { "specs/auth.spec.ts": baseSpec },
      ...custom,
    }),
    [{ kind: "test", file: "specs/auth.spec.ts", name: "contract: auth token" }],
  );
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "specs/auth-moved.spec.ts", previous_filename: "specs/auth.spec.ts", status: "renamed" }],
      baseText: { "specs/auth.spec.ts": baseSpec },
      headText: { "specs/auth-moved.spec.ts": baseSpec },
      ...custom,
    }),
    [{ kind: "test", file: "specs/auth.spec.ts", name: "contract: auth token" }],
  );
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "specs/auth.spec.ts", status: "modified" }],
      baseText: { "specs/auth.spec.ts": baseSpec },
      headText: { "specs/auth.spec.ts": `${baseSpec}\ntest("contract: extra", () => {\n  assert.ok(true);\n});\n` },
      ...custom,
    }),
    [],
  );
  // Files outside both lists pass.
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "src/app.ts", status: "modified" }],
      ...custom,
    }),
    [],
  );

  // AC-5: valid config with empty paths still enforces configured tests in approvePrGated.
  const { dir, agentId, pr, head } = setupApproveEnv(t, {
    pr: 57,
    repoBase: {
      configText: YAML.stringify({
        maintainers: ["alice"],
        coreContracts: { paths: [], tests: ["specs/**/*.spec.ts"] },
      }),
    },
  });
  const ghEditTest = makeGh({
    files: [{ filename: "specs/auth.spec.ts", status: "modified" }],
    baseContents: { "specs/auth.spec.ts": baseSpec },
    headContents: { "specs/auth.spec.ts": baseSpec.replace("1, 1", "1, 2") },
  });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: ghEditTest, now: T0 + 300 }),
    (err) => err.gateCode === "core-contract" && err.message.includes("specs/auth.spec.ts"),
  );
  const ghOtherFile = makeGh({
    files: [{ filename: "src/app.ts", status: "modified" }],
  });
  const ok = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], reason: "clean", paseoAgentId: agentId, ghExec: ghOtherFile, now: T0 + 310 });
  assert.equal(ok.pr, pr);
});

test("reviewer finding #1: trailing-space glob matches filename with trailing space", () => {
  assert.deepEqual(
    contractChanges({
      files: [{ filename: "policy.json ", status: "modified" }],
      paths: ["policy.json "],
    }),
    [{ kind: "file", file: "policy.json ", name: "policy.json " }],
  );
  assert.equal(isCoreContractFile("policy.json", ["policy.json "]), false);
  assert.equal(isCoreContractFile("a.txt", ["   "]), false);
});

test("reviewer finding #2: core-contract card note reports check failure and directs to details in en and zh-CN", (t) => {
  const { dir, st, agentId, pr, head } = setupApproveEnv(t, { pr: 58, repoBase: { record: false } });
  assert.throws(
    () => approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], paseoAgentId: agentId, ghExec: makeGh({ files: [{ filename: "README.md", status: "modified" }] }), now: T0 + 400 }),
    (err) => err.gateCode === "core-contract",
  );
  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc: st.doc("supervisor").get(), now: T0 + 450 });
  const card = inbox.byKey[`pr:${pr}:${head}`];
  assert.equal(card.note, SUPERVISOR_FAILED_NOTES["core-contract"]);
  assert.match(card.note, /core-contract check failed/i);
  assert.match(card.note, /details/i);
  assert.doesNotMatch(card.note, /changes a core contract/i);
  assert.equal(enCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"], SUPERVISOR_FAILED_NOTES["core-contract"]);
  assert.match(zhCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"], /核心契约检查未通过/);
  assert.match(zhCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"], /详情/);
  assert.doesNotMatch(zhCatalog.messages["kit.forYou.supervisor.approveFailed.core-contract"], /修改了核心契约/);
});

test("reviewer finding #3: old config without coreContracts allows test/ edit under empty defaults", (t) => {
  const { dir, agentId, pr, head } = setupApproveEnv(t, {
    pr: 59,
    repoBase: { configText: YAML.stringify({ maintainers: ["alice"] }) },
  });
  const baseTest = `test("contract: legacy guard", () => {\n  assert.equal(1, 1);\n});\n`;
  const ghLegacy = makeGh({
    files: [{ filename: "test/legacy.test.mjs", status: "modified" }],
    baseContents: { "test/legacy.test.mjs": baseTest },
    headContents: { "test/legacy.test.mjs": baseTest.replace("1, 1", "1, 2") },
  });
  const res = approvePrGated({ dir, root: dir, pr, head, maintainers: ["alice"], reason: "old config", paseoAgentId: agentId, ghExec: ghLegacy, now: T0 + 500 });
  assert.equal(res.pr, pr);
});
