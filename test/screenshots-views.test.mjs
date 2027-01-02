// Tests for scripts/screenshots/views.mjs and scripts/screenshots/views.json: the steps that open each --views view are data,
// run by the closed step vocabulary of frames.mjs. A new view that uses only permitted step kinds is a change to views.json alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { STEP_OPS, runSteps, validateSteps } from "../scripts/screenshots/frames.mjs";
import { loadViews, runViewSteps, validateViews } from "../scripts/screenshots/views.mjs";

const EXPECTED_VIEWS = [
  "tasks", "reviews", "in-flight", "recently-merged", "apm", "stats", "docs", "review-sheet", "review-sheet-confirm",
  "review-sheet-approved", "review-sheet-revise", "review-sheet-images", "review-sheet-viewer", "request", "request-preview",
  "requests-list", "agents-sheet", "agent-profile", "apm-config", "apm-config-save", "stats-checkout", "settings", "settings-repo",
  "settings-kit", "settings-about", "settings-live", "settings-notifications", "settings-discard", "settings-picker",
  "settings-permissions", "settings-details", "settings-add", "settings-edit", "settings-remove",
];

const view = (steps, extra = {}) => ({ v: 1, views: { demo: { page: "board", steps, ...extra } } });
const reject = (data, pattern) => assert.throws(() => validateViews(data), pattern);

test("loadViews validates views.json and the names are the known views", () => {
  const { names } = loadViews();
  assert.deepEqual([...names].sort(), [...EXPECTED_VIEWS].sort());
});

test("the step kinds are exactly the closed list", () => {
  assert.deepEqual([...STEP_OPS].sort(), [
    "clickLabel", "clickRole", "clickText", "ensureNewRequest", "fillLabel", "harnessNext", "holdButton", "ifPresent", "press", "reload",
    "require", "scrollLabel", "scrollRole", "sheetWidth", "shoot", "tab", "wait", "waitLabel",
  ]);
});

test("a view that uses only permitted step kinds validates from a fixture file, with no change to any scripts/screenshots/*.mjs file", () => {
  const tmp = path.join(path.dirname(fileURLToPath(import.meta.url)), "../.apm/tmp");
  fs.mkdirSync(tmp, { recursive: true }); // a fresh checkout (CI) has no .apm/tmp
  const dir = fs.mkdtempSync(path.join(tmp, "views-fixture-"));
  try {
    const file = path.join(dir, "views.json");
    fs.writeFileSync(file, JSON.stringify(view([
      { op: "tab", name: "Stats", optional: true },
      { op: "clickRole", role: "button", name: { i18n: { key: "stats.checkout.changeA11y", fallback: "Change checkout" }, match: "exact" }, optional: true },
      { op: "wait", ms: 300 },
    ], { fresh: true, resetAfter: true })));
    assert.deepEqual(loadViews(file).names, ["demo"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown step kind fails with a clear message", () => {
  reject(view([{ op: "goto", url: "file:///etc/passwd" }]), /views\.demo\.steps\[0\]: unknown step op "goto"/);
  reject(view([{ op: "evaluate", code: "1" }]), /unknown step op "evaluate"/);
  reject(view([{ op: "exec", command: "ls" }]), /unknown step op "exec"/);
});

test("unknown keys fail, for example evaluate, goto and url", () => {
  for (const key of ["evaluate", "goto", "url", "path", "command", "__proto__", "constructor"]) {
    const step = JSON.parse(`{"op":"wait","ms":100,${JSON.stringify(key)}:"x"}`);
    reject(view([step]), new RegExp(`unknown key "${key}"`));
  }
  reject({ v: 1, views: { demo: { page: "board", steps: [{ op: "wait", ms: 1 }], evaluate: "1" } } }, /unknown key "evaluate"/);
  reject({ v: 1, views: {}, url: "x" }, /unknown key "url"/);
});

test("builtins are a closed list; a view needs steps or a builtin", () => {
  reject({ v: 1, views: { demo: { page: "board", builtin: "shell" } } }, /unsupported builtin "shell"/);
  reject({ v: 1, views: { demo: { page: "board" } } }, /must set "builtin" or "steps"/);
  reject({ v: 1, views: { demo: { page: "agents", steps: [{ op: "wait", ms: 1 }] } } }, /page: must be "board"/);
  reject({ v: 1, views: { "Bad Name": { page: "board", steps: [{ op: "wait", ms: 1 }] } } }, /invalid view name/);
});

test("ifPresent nests at most two levels", () => {
  const wait = { op: "wait", ms: 1 };
  const nest = (then) => ({ op: "ifPresent", role: "button", name: { text: "A" }, then });
  validateViews(view([nest([nest([wait])])]));
  reject(view([nest([nest([nest([wait])])])]), /ifPresent nests at most 2 levels/);
});

test("require, ifPresent, sheetWidth and whenScenario validate their keys", () => {
  reject(view([{ op: "require", role: "dialog" }]), /message: expected non-empty string/);
  reject(view([{ op: "require", role: "dialog", label: { text: "x" }, message: "m" }]), /exactly one of "role", "label" or "text"/);
  reject(view([{ op: "ifPresent", role: "button", name: { text: "A" } }]), /must set "then" or "else"/);
  reject(view([{ op: "sheetWidth", width: 300 }]), /unknown key "width"/);
  reject(view([{ op: "wait", ms: 1, whenScenario: "Bad Name" }]), /whenScenario/);
  reject(view([{ op: "clickRole", role: "button", within: "body", name: { text: "A" } }]), /within: must be "dialog"/);
});

test("anyOf takes two to four matchers and does not nest", () => {
  const click = (name) => view([{ op: "clickRole", role: "button", name }]);
  validateViews(click({ anyOf: [{ text: "a" }, { text: "b", match: "exact" }] }));
  reject(click({ anyOf: [{ text: "a" }] }), /anyOf: expected 2\.\.4 matchers/);
  reject(click({ anyOf: [{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }, { text: "e" }] }), /anyOf: expected 2\.\.4 matchers/);
  reject(click({ anyOf: [{ text: "a" }, { anyOf: [{ text: "b" }, { text: "c" }] }] }), /anyOf cannot be nested/);
  reject(click({ anyOf: [{ text: "a" }, { text: "b" }], text: "x" }), /unknown key "text"/);
});

// A page that records each action. count() and isVisible() answer from `present`.
function mockPage(log, present = new Set()) {
  const name = (arg) => (arg instanceof RegExp ? `/${arg.source}/` : String(arg));
  const loc = (kind, arg, opts) => ({
    first: () => loc(kind, arg, opts),
    count: async () => (present.has(name(arg)) ? 1 : 0),
    isVisible: async () => present.has(name(arg)),
    click: async () => log.push(["click", kind, name(arg)]),
    waitFor: async () => { if (!present.has(name(arg))) throw new Error("timeout"); log.push(["waitFor", kind, name(arg)]); },
    fill: async (value) => log.push(["fill", kind, name(arg), value]),
    getByRole: (role, o) => loc(`${kind}>role:${role}`, o?.name, o),
  });
  return {
    waitForTimeout: async (ms) => log.push(["wait", ms]),
    reload: async () => log.push(["reload"]),
    getByRole: (role, o) => loc(`role:${role}`, o?.name ?? role, o),
    getByLabel: (p, o) => loc("label", p, o),
    getByText: (p, o) => loc("text", p, o),
  };
}

const run = (page, def, options = {}) => runViewSteps(page, def, { tr: async (_p, _k, fb) => fb, tab: async () => {}, ...options });

test("require collects a failure with the message and the run goes on; ifPresent picks its branch", async () => {
  const log = [];
  const failures = [];
  const def = {
    steps: [
      { op: "require", role: "dialog", message: "the sheet did not open" },
      { op: "ifPresent", role: "heading", name: { text: "Settings", match: "exact" }, visible: true, then: [{ op: "wait", ms: 1 }], else: [{ op: "wait", ms: 2 }] },
      { op: "reload" },
    ],
  };
  await run(mockPage(log), def, { fail: (m) => failures.push(m) });
  assert.deepEqual(failures, ["the sheet did not open"]);
  assert.deepEqual(log, [["wait", 2], ["reload"]]);

  const log2 = [];
  await run(mockPage(log2, new Set(["Settings", "dialog"])), def, { fail: (m) => failures.push(m) });
  assert.deepEqual(failures, ["the sheet did not open"]);
  assert.deepEqual(log2, [["waitFor", "role:dialog", "dialog"], ["wait", 1], ["reload"]]);
});

test("anyOf joins escaped parts; whenScenario and sheetWidth run from the context only", async () => {
  const log = [];
  const def = {
    steps: [
      { op: "clickRole", role: "button", name: { anyOf: [{ text: "a.b", match: "exact" }, { text: "c(d", match: "prefix" }] } },
      { op: "clickRole", role: "button", name: { text: "repos only" }, whenScenario: "repos" },
      { op: "sheetWidth" },
    ],
  };
  const page = mockPage(log, new Set(["/(?:^a\\.b$)|(?:^c\\(d)/"]));
  await run(page, def, { scenario: "", setSheetWidth: async () => log.push(["sheetWidth"]) });
  assert.deepEqual(log, [["click", "role:button", "/(?:^a\\.b$)|(?:^c\\(d)/"], ["sheetWidth"]]);

  const log2 = [];
  await run(mockPage(log2, new Set(["repos only"])), def, { scenario: "repos", setSheetWidth: async () => {} });
  assert.ok(log2.some((e) => e[0] === "click" && e[2] === "repos only"));
});

test("an optional click on a control that never shows is skipped after the wait, with no error", async () => {
  const page = { getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => { throw new Error("timeout"); } }) }) };
  await run(page, { steps: [{ op: "clickRole", role: "button", name: { text: "Gone" }, optional: true }] });
});

test("run.mjs exits 1 on an unknown --views name and lists the known names, before any browser starts", () => {
  const runner = fileURLToPath(new URL("../scripts/screenshots/run.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [runner, "--views", "no-such-view"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown --views no-such-view; use tasks,reviews,/);
  assert.match(result.stderr, /settings-remove,agents,sidebar\./);
});

test("a view refuses shoot and holdButton, also inside ifPresent", () => {
  reject(view([{ op: "shoot", count: 1 }]), /step op "shoot" is not allowed here/);
  reject(view([{ op: "holdButton", name: { text: "A" }, downFrames: 1, upFrames: 1 }]), /step op "holdButton" is not allowed here/);
  reject(view([{ op: "ifPresent", role: "button", name: { text: "A" }, then: [{ op: "shoot", count: 1 }] }]), /"shoot" is not allowed here/);
  // The refusal does not leak to the next validation: frames still take shoot.
  validateSteps([{ op: "shoot", count: 1 }], "board", "frames.x.steps");
});

test("the steps of a whole view, ifPresent lists included, are at most 50", () => {
  const wait = { op: "wait", ms: 1 };
  const nest = (n) => ({ op: "ifPresent", role: "button", name: { text: "A" }, then: Array(n).fill(wait), else: Array(n).fill(wait) });
  validateViews(view([nest(10), nest(10)]));
  reject(view([nest(20), nest(20)]), /at most 50 steps in total/);
  reject(view([{ op: "ifPresent", role: "button", name: { text: "A" }, then: [nest(50)], else: Array(50).fill(wait) }]), /at most 50 steps in total|expected 0\.\.50 steps/);
});

test("a view waits for an optional control that renders late; a frame skips at once", async () => {
  const late = (log) => ({
    waitForTimeout: async () => {},
    getByRole: () => ({ first: () => ({ count: async () => 0, click: async () => log.push("click") }) }),
  });
  const steps = [{ op: "clickRole", role: "button", name: { text: "Review" }, optional: true }];
  const inView = [];
  await run(late(inView), { steps });
  assert.deepEqual(inView, ["click"]);
  const inFrame = [];
  await runSteps(late(inFrame), steps, { tr: async (_p, _k, fb) => fb });
  assert.deepEqual(inFrame, []);
});

test("every view of views.json validates its steps with the shared validator and has no raw code", () => {
  const { views } = loadViews();
  const text = JSON.stringify(views);
  assert.ok(!/evaluate|goto|child_process|require\(|import\(|http:|https:|file:/.test(text));
  for (const def of Object.values(views)) assert.equal(def.page, "board");
});
