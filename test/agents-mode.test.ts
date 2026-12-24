import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AGENTS_MODES, DEFAULT_AGENTS_MODE, effectiveMode, modeReads } from "../client/agents-line.ts";
import { keptRead, keptWrite } from "../client/kept.ts";

const src = (f: string) => readFileSync(new URL(`../client/${f}`, import.meta.url), "utf8");

test("agents mode: the default is Full flow and the switch offers both modes", () => {
  assert.equal(DEFAULT_AGENTS_MODE, "full");
  assert.deepEqual(AGENTS_MODES.map((m) => [m.value, m.label]), [["full", "Full flow"], ["lite", "Lite"]]);
});

test("agents mode: Lite opens no line read and Full flow opens no runs history read", () => {
  const lite = modeReads("lite");
  const full = modeReads("full");
  for (const line of ["apm.line.at", "apm.line.events", "apm.line.changed"]) {
    assert.ok(full.includes(line), `full flow reads ${line}`);
    assert.ok(!lite.includes(line), `lite does not read ${line}`);
  }
  for (const page of ["apm.runs.page", "apm.attention.page", "apm.run.get"]) {
    assert.ok(lite.includes(page), `lite reads ${page}`);
    assert.ok(!full.includes(page), `full flow does not read ${page}`);
  }
});

test("agents mode: an open-run request shows Lite, whatever mode was kept", () => {
  assert.equal(effectiveMode("full", { run: "r1", nonce: 1 }), "lite");
  assert.equal(effectiveMode("full", null), "full");
  assert.equal(effectiveMode("lite", undefined), "lite");
});

test("agents mode: an open-run request also keeps Lite, so consuming it does not fall back to Full flow", () => {
  assert.match(src("AgentsTab.tsx"), /if \(openRun && kept !== "lite"\) setKept\("lite"\)/);
});

test("agents mode: picking Full flow drops a pending open-run request, so the switch is never dead", () => {
  assert.match(src("AgentsTab.tsx"), /if \(m === "full"\) onConsumeOpenRun\?\.\(\); setKept\(m\)/);
});

test("agents mode: a Lite request reaches a mounted tab and is applied once", () => {
  const tab = src("AgentsTab.tsx");
  assert.match(tab, /liteRequest/);
  assert.match(tab, /keptWrite\("agents\.liteSeen"/);
  const screen = src("Screen.tsx");
  assert.match(screen, /running: \(\) => openRuns\(params\?\.repo\)/);
  // The openRuns action bumps the Lite request (test/screen-nav.test.ts).
  assert.match(screen, /dispatch\(\{ type: "openRuns", run: runId \}\)/);
});

test("agents mode: the toolbar Refresh reads the Runs sections in Lite, and the dialog and tasks open Lite without a run too", () => {
  assert.match(src("Screen.tsx"), /=== "lite"\) return retryLite\(\)/);
  assert.match(src("AgentsLite.tsx"), /setLiteRetry\(retry\)/);
  // It registers once per `retry`, and `retry` keeps its reference until the view changes (and selects again itself).
  assert.match(src("AgentsLite.tsx"), /return \(\) => setLiteRetry\(null\); \}, \[retry\]\)/);
  assert.match(src("useRunsPaging.ts"), /const retry = useCallback\(\(\) => \{ tracker\.retry\(\); tracker\.select\(repo, filter, base, liveIds\); \}, \[tracker, repo, filter, base, liveIds\]\)/);
  const dialog = src("AlreadyRunningDialog.tsx");
  assert.ok(!dialog.includes("OpenApmContext") && !dialog.includes("APM panel") && dialog.includes("OpenRunsContext"));
  assert.match(src("TaskBoard.tsx"), /openRuns\(issue\.repo, run\?\.run\)/);
});

test("agents mode: the kept mode survives a remount", () => {
  assert.equal(keptRead("agents.mode.test", "full"), "full");
  keptWrite("agents.mode.test", "full", "lite");
  assert.equal(keptRead("agents.mode.test", "full"), "lite");
});

test("agents mode: the component split keeps the line hooks in Full flow and the runs hooks in Lite", () => {
  const tab = src("AgentsTab.tsx");
  const full = tab.slice(tab.indexOf("function FullFlow"));
  const shell = tab.slice(tab.indexOf("export function AgentsTab"), tab.indexOf("function FullFlow"));
  for (const hook of ["useRpc(lineAt)", "useRpc(lineEvents)", "useBoardSubscription(lineChanged", "frameScheduler("]) {
    assert.ok(full.includes(hook), `FullFlow holds ${hook}`);
    assert.ok(!shell.includes(hook), `the shell does not hold ${hook}`);
  }
  const lite = src("AgentsLite.tsx");
  for (const line of ["lineAt", "lineEvents", "lineChanged", "frameScheduler"]) assert.ok(!lite.includes(line), `Lite does not use ${line}`);
  assert.ok(lite.includes("useRunsPaging"));
  assert.ok(!full.includes("useRunsPaging") && !full.includes("runsPage") && !full.includes("attentionPage"));
});

test("agents mode: the APM tab has no Runs panel and no run brief", () => {
  const apm = src("Apm.tsx");
  for (const gone of ["RunSlotsPanel", "useRunsPaging", "TaskBrief", "openRun"]) assert.ok(!apm.includes(gone), `Apm.tsx has no ${gone}`);
});
