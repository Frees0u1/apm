// Tests for scripts/screenshots/frames.mjs and scripts/screenshots/frames.json:
// closed schema validation, parity with the 19 existing frame names, trust-boundary rejections,
// and closed-vocabulary step execution without arbitrary host code.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { frameOutputBase, loadFrames, runFrameSteps, validateFrames } from "../scripts/screenshots/frames.mjs";

const EXPECTED_FRAMES = [
  "press",
  "view",
  "sheet",
  "approve-stamp",
  "move",
  "move-sheet",
  "follow-up-report",
  "follow-up-add",
  "follow-up-edit",
  "count",
  "settings",
  "permissions",
  "settings-groups",
  "settings-shortcuts",
  "agents",
  "exit-ship",
  "exit-plan",
  "day-change",
  "flip",
  "image-viewer",
  "in-flight-details",
  "machine-decisions",
  "provider-state",
];

test("loadFrames validates scripts/screenshots/frames.json and matches all 20 existing frame names", () => {
  const { names, frames } = loadFrames();
  assert.deepEqual(names, EXPECTED_FRAMES);
  assert.equal(frames["day-change"].builtin, "day-change");
  assert.equal(frames["image-viewer"].builtin, "image-viewer");
  assert.equal(frames.move.builtin, "move");
  assert.equal(frames.count.wideOnly, true);
  assert.equal(frames.agents.page, "agents");
  assert.equal(frames["exit-ship"].then, "ship");
  assert.equal(frames["exit-plan"].then, "plan");
});

test("validateFrames rejects unknown keys, unknown ops, raw regexes, invalid identifiers, and code strings", () => {
  const validBase = () => ({
    v: 1,
    frames: {
      demo: { page: "board", steps: [{ op: "shoot", count: 1 }] },
    },
  });

  // Top-level unknown key or wrong version.
  assert.throws(() => validateFrames({ ...validBase(), extra: true }), /unknown key/);
  assert.throws(() => validateFrames({ ...validBase(), v: 2 }), /expected v=1/);

  // Invalid frame name (path traversal / prototype key).
  assert.throws(() => validateFrames({ v: 1, frames: { "../escape": { page: "board", steps: [{ op: "shoot", count: 1 }] } } }), /invalid frame name/);
  assert.throws(() => validateFrames({ v: 1, frames: { constructor: { page: "board", steps: [{ op: "shoot", count: 1 }] } } }), /invalid frame name/);

  // Unknown frame key and invalid query identifiers.
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", eval: "process.exit()", steps: [{ op: "shoot", count: 1 }] } } }), /unknown key/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", scenario: "a&b=1", steps: [{ op: "shoot", count: 1 }] } } }), /scenario/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "agents", state: "live&x=1", steps: [{ op: "shoot", count: 1 }] } } }), /state/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "agents", then: "../bad", steps: [{ op: "shoot", count: 1 }] } } }), /then/);

  // Unknown operation or code execution attempt.
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "evaluate", code: "alert(1)" }] } } }), /unknown step op/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "exec", cmd: "id" }] } } }), /unknown step op/);

  // Raw regex / code keys inside matcher.
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "clickRole", role: "button", name: { regex: ".*" } }] } } }), /unknown key/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "clickRole", role: "button", name: { text: "OK", slots: { __X__: ".*" } } }] } } }), /match|digits|any/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "clickRole", role: "button", name: { text: "OK", slots: { __X__: "(a+)+" } } }] } } }), /digits/);

  // Unknown role, unknown key, out-of-bounds wait/shoot, harnessNext on board page.
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "clickRole", role: "script", name: { text: "x" } }] } } }), /unsupported role/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "press", key: "Control+Shift+I" }] } } }), /unsupported key/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "wait", ms: 99999 }] } } }), /integer between/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "shoot", count: 999 }] } } }), /integer between/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", steps: [{ op: "harnessNext" }] } } }), /agents pages/);

  // Unknown builtin or both builtin and steps.
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", builtin: "shell" } } }), /unsupported builtin/);
  assert.throws(() => validateFrames({ v: 1, frames: { demo: { page: "board", builtin: "move", steps: [{ op: "shoot", count: 1 }] } } }), /exactly one/);

  // Repeated slot placeholders (ReDoS guard).
  assert.throws(
    () => validateFrames({
      v: 1,
      frames: {
        demo: {
          page: "board",
          steps: [{ op: "clickText", text: { text: `${"__X__".repeat(20)}Z`, slots: { __X__: "any" } } }],
        },
      },
    }),
    /at most 1 placeholder/,
  );
});

test("runFrameSteps rejects repeated placeholder occurrences in resolved i18n text", async () => {
  const fakePage = {
    getByText: () => ({ first: () => ({ click: async () => {} }) }),
  };
  const def = {
    page: "board",
    steps: [{
      op: "clickText",
      text: { i18n: { key: "demo.label", fallback: "Item __X__" }, slots: { __X__: "any" } },
    }],
  };
  await assert.rejects(
    () => runFrameSteps(fakePage, def, {
      shoot: async () => {},
      tab: async () => {},
      ensureNewRequest: async () => {},
      tr: async () => "__X__ __X__ Z",
    }),
    /at most 1 placeholder/,
  );
});

test("frameOutputBase sanitizes suffix arguments and blocks path traversal", () => {
  const { frames } = loadFrames();
  const base = frameOutputBase("/tmp/shots", "view", frames.view, { args: { to: "Stats" }, size: "wide", theme: "light", reduce: false });
  assert.equal(base, "/tmp/shots/view-stats-wide-light");
  assert.throws(
    () => frameOutputBase("/tmp/shots", "view", frames.view, { args: { to: "../../etc/passwd" }, size: "wide", theme: "light", reduce: false }),
    /Invalid --to/,
  );
  assert.throws(
    () => frameOutputBase("/tmp/shots", "view", frames.view, { args: { to: "   " }, size: "wide", theme: "light", reduce: false }),
    /Invalid --to/,
  );
  const zhBase = frameOutputBase("/tmp/shots", "view", frames.view, { args: { to: "统计" }, size: "wide", theme: "light", reduce: false });
  assert.equal(zhBase, "/tmp/shots/view-统计-wide-light");
  const agentsBase = frameOutputBase("/tmp/shots", "agents", frames.agents, { args: {}, size: "phone", theme: "light", reduce: true });
  assert.equal(agentsBase, "/tmp/shots/agents-phone-reduce");
});

test("a frame step with whenScenario runs only for the scenario that the caller passes (run.mjs passes def.scenario)", async () => {
  const def = { page: "board", scenario: "follow-ups", steps: [{ op: "wait", ms: 5, whenScenario: "follow-ups" }, { op: "wait", ms: 7, whenScenario: "other" }] };
  const log = [];
  const page = { waitForTimeout: async (ms) => log.push(ms) };
  await runFrameSteps(page, def, { scenario: def.scenario, shoot: async () => {} });
  assert.deepEqual(log, [5]);
  assert.match(fs.readFileSync(new URL("../scripts/screenshots/run.mjs", import.meta.url), "utf8"), /scenario: def\.scenario \?\? ""/);
});

test("runFrameSteps executes every fixed step type without arbitrary host code", async () => {
  const log = [];
  const makeLoc = (kind, arg, opts) => ({
    first: () => ({
      count: async () => (String(arg).includes("Missing") ? 0 : 1),
      click: async () => log.push(["click", kind, arg instanceof RegExp ? arg.source : arg, opts?.exact ?? false]),
      scrollIntoViewIfNeeded: async () => log.push(["scroll", kind, arg instanceof RegExp ? arg.source : arg]),
      waitFor: async () => log.push(["waitFor", kind, arg instanceof RegExp ? arg.source : arg]),
      fill: async (val) => log.push(["fill", kind, arg instanceof RegExp ? arg.source : arg, val]),
      hover: async () => log.push(["hover", kind, arg]),
    }),
  });
  const fakePage = {
    waitForTimeout: async (ms) => log.push(["wait", ms]),
    keyboard: { press: async (key) => log.push(["press", key]) },
    mouse: {
      down: async () => log.push(["mouseDown"]),
      up: async () => log.push(["mouseUp"]),
    },
    getByRole: (role, opts) => makeLoc(`role:${role}`, opts.name, opts),
    getByLabel: (pat, opts) => makeLoc("label", pat, opts),
    getByText: (pat, opts) => makeLoc("text", pat, opts),
    evaluate: async (expr) => log.push(["evaluate", expr]),
  };

  const def = {
    page: "agents",
    steps: [
      { op: "ensureNewRequest" },
      { op: "tab", name: "Tasks" },
      { op: "tab", arg: "from", whenArg: "from" },
      { op: "wait", ms: 200 },
      { op: "clickText", text: { text: "CompactOnly", match: "exact" }, when: "compact" },
      { op: "clickLabel", label: { text: "Missing", match: "contains" }, optional: true },
      { op: "clickRole", role: "button", name: { text: "Machine (1)", match: "prefix" } },
      { op: "clickRole", role: "button", name: { i18n: { key: "tasks.card.moveA11y", fallback: "Move #__NUM__", vars: { number: "__NUM__" } }, slots: { __NUM__: "digits" } } },
      { op: "scrollRole", role: "button", name: { text: "Details", match: "exact" } },
      { op: "fillLabel", label: { text: "Search" }, value: "219" },
      { op: "waitLabel", label: { text: "Result" } },
      { op: "holdButton", name: { text: "New request" }, downFrames: 2, upFrames: 3 },
      { op: "press", key: "Escape" },
      { op: "harnessNext" },
      { op: "shoot", count: 4 },
    ],
  };

  await runFrameSteps(fakePage, def, {
    args: { from: "For you" },
    compact: false,
    shoot: async (n) => log.push(["shoot", n]),
    tab: async (name) => log.push(["tab", name]),
    ensureNewRequest: async () => log.push(["ensureNewRequest"]),
    tr: async (_p, _k, fb) => fb,
  });

  assert.deepEqual(log, [
    ["ensureNewRequest"],
    ["tab", "Tasks"],
    ["tab", "For you"],
    ["wait", 200],
    // CompactOnly skipped because compact is false; Missing skipped because count() is 0.
    ["click", "role:button", "^Machine \\(1\\)", false],
    ["click", "role:button", "^Move #\\d+$", false],
    ["scroll", "role:button", "Details"],
    ["fill", "label", "Search", "219"],
    ["waitFor", "label", "Result"],
    ["hover", "role:button", "New request"],
    ["mouseDown"],
    ["shoot", 2],
    ["mouseUp"],
    ["shoot", 3],
    ["press", "Escape"],
    ["evaluate", "window.__next()"],
    ["shoot", 4],
  ]);
});
