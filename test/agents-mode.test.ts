import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AGENTS_MODES, DEFAULT_AGENTS_MODE, effectiveMode, modeReads } from "../client/agents-line.ts";
import { t } from "../client/i18n/index.ts";
import { keptRead, keptWrite } from "../client/kept.ts";

const src = (f: string) => readFileSync(new URL(`../client/${f}`, import.meta.url), "utf8");

test("agents mode: the default is Full flow and the switch offers both modes", () => {
  assert.equal(DEFAULT_AGENTS_MODE, "full");
  assert.deepEqual(AGENTS_MODES.map((m) => [m.value, t(m.labelKey)]), [["full", "Full flow"], ["lite", "Lite"]]);
});

test("agents mode: Lite opens no line read and Full flow opens no runs history read", () => {
  const lite = modeReads("lite");
  const full = modeReads("full");
  for (const line of ["apm.line.at", "apm.line.changed"]) {
    assert.ok(full.includes(line), `full flow reads ${line}`);
    assert.ok(!lite.includes(line), `lite does not read ${line}`);
  }
  assert.ok(!full.includes("apm.line.events"), "full flow is live only: no replay read");
  // The planned lanes follow the Tasks dispatch order, read from the issues query Tasks shares; Lite has no lanes.
  assert.ok(full.includes("apm.issues"), "full flow reads the issues for the dispatch order");
  assert.ok(!lite.includes("apm.issues"), "lite does not read the issues");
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

test("agents mode: an open-run or runs-filter request also keeps Lite, so consuming it does not fall back to Full flow", () => {
  assert.match(src("AgentsTab.tsx"), /if \(\(openRun \|\| runsFilter\) && kept !== "lite"\) setKept\("lite"\)/);
});

test("agents mode: picking Full flow drops pending open-run and runs-filter requests, so the switch is never dead", () => {
  assert.match(src("AgentsTab.tsx"), /if \(m === "full"\) \{ onConsumeOpenRun\?\.\(\); onConsumeRunsFilter\?\.\(\); \} setKept\(m\)/);
});

test("agents mode: a Lite request reaches a mounted tab and is applied once", () => {
  const tab = src("AgentsTab.tsx");
  assert.match(tab, /liteRequest/);
  assert.match(tab, /keptWrite\("agents\.liteSeen"/);
  const screen = src("Screen.tsx");
  assert.match(screen, /running: \(\) => openRuns\(params\?\.repo\)/);
  // The openRuns action bumps the Lite request (test/screen-nav.test.ts).
  assert.match(screen, /dispatch\(\{ type: "openRuns", run: runId, filter \}\)/);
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
  for (const hook of ["useRpc(lineAt)", "useBoardSubscription(lineChanged"]) {
    assert.ok(full.includes(hook), `FullFlow holds ${hook}`);
    assert.ok(!shell.includes(hook), `the shell does not hold ${hook}`);
  }
  // Full flow is live only: no replay read, no frame scheduler, no replay state.
  for (const gone of ["lineEvents", "frameScheduler", "replay-state", "replayReducer"]) assert.ok(!tab.includes(gone), `AgentsTab does not use ${gone}`);
  const lite = src("AgentsLite.tsx");
  for (const line of ["lineAt", "lineChanged"]) assert.ok(!lite.includes(line), `Lite does not use ${line}`);
  assert.ok(lite.includes("useRunsPaging"));
  assert.ok(!full.includes("useRunsPaging") && !full.includes("runsPage") && !full.includes("attentionPage"));
});

test("agents mode: Full flow and Lite draw one shared title row, outside Lite's centred column", () => {
  const row = src("AgentsTitleRow.tsx");
  // Heading, then the switch right beside it, then the mode's controls at the right end; the heading and the switch never shrink.
  const heading = row.indexOf(">{t(\"agents.title\")}</Text>");
  const sw = row.indexOf("{modeSwitch}");
  const rest = row.indexOf("{children}");
  assert.ok(heading > 0 && heading < sw && sw < rest, "Agents, then the switch, then the controls");
  assert.match(row, /accessibilityRole="header" numberOfLines=\{1\} style=\{\{ flexShrink: 0,/);
  assert.match(row, /style=\{\{ flexShrink: 0, width: compact \? AGENTS_SWITCH_WIDTH\.compact : AGENTS_SWITCH_WIDTH\.wide \}\}/);
  // One padding and one minimum height for both modes; no width cap, so the row is full width in both.
  assert.match(row, /paddingHorizontal: compact \? space\[3\] : space\[4\], paddingVertical: space\[1\], minHeight: compact \? AGENTS_TITLE_ROW_HEIGHT\.compact : AGENTS_TITLE_ROW_HEIGHT\.wide/);
  assert.ok(!row.includes("maxWidth"));
  const line = src("AgentsLine.tsx");
  assert.match(line, /<AgentsTitleRow modeSwitch=\{p\.modeSwitch\}>/);
  assert.ok(!line.includes(">Agents</Text>"), "Full flow has no title of its own");
  const lite = src("AgentsLite.tsx");
  assert.ok(!lite.includes(">Agents</Text>"), "Lite has no title of its own");
  // In Lite the row sits above the scroll view, so the centred Runs column does not move it.
  const at = lite.indexOf("<AgentsTitleRow modeSwitch={p.modeSwitch} />");
  assert.ok(at > 0 && at < lite.indexOf("<ScrollView"), "the Lite title row is above the ScrollView");
  // The switch is made once, in the shell, and the Full screen button stays in Line (the feature map reads both there).
  assert.match(src("AgentsTab.tsx"), /const modeSwitch = <Segmented /);
  assert.match(line.slice(line.indexOf("function Line(")), /label=\{t\(p\.full \? "agents\.line\.exitFullScreen" : "agents\.line\.fullScreen"\)\}/);
});

test("agents mode: on a narrow phone the right-end controls wrap below instead of overlapping, and Lite never wraps", () => {
  const row = src("AgentsTitleRow.tsx");
  // The first line starts at the top padding and the heading and switch group fills the row's inner height, so the first
  // line has one height and one place with one line (Lite) or two (Full flow wrapped): the heading does not move.
  assert.match(row, /flexDirection: "row", flexWrap: "wrap", alignItems: "center", alignContent: "flex-start"/);
  assert.match(row, /const AGENTS_TITLE_LINE_HEIGHT = \{ compact: AGENTS_TITLE_ROW_HEIGHT\.compact - 2 \* space\[1\], wide: AGENTS_TITLE_ROW_HEIGHT\.wide - 2 \* space\[1\] \}/);
  assert.match(row, /paddingVertical: space\[1\]/, "the line height subtracts the row's vertical padding");
  const group = row.indexOf("minHeight: compact ? AGENTS_TITLE_LINE_HEIGHT.compact : AGENTS_TITLE_LINE_HEIGHT.wide }}>");
  assert.ok(group > 0 && group < row.indexOf(">{t(\"agents.title\")}</Text>") && row.indexOf("{modeSwitch}") < row.indexOf("{children}"), "the heading and the switch are in the full-height group");
  assert.ok(row.indexOf("</View>", row.indexOf("{modeSwitch}</View>") + 1) < row.indexOf("{children"), "the group closes before the controls");
  // The controls take at least their fixed parts on the first line: the tag frame (about 50), the gap (8) and the 40 px touch button.
  const min = Number(row.match(/const CONTROLS_MIN = (\d+);/)?.[1]);
  assert.ok(min >= 50 + 8 + 40, `CONTROLS_MIN ${min} holds the tag frame, the gap and the button`);
  assert.match(row, /flexGrow: 1, flexShrink: 1, flexBasis: CONTROLS_MIN, minWidth: 0/);
  // Lite passes no controls, so it renders no right-end box that could wrap.
  assert.match(row, /\{children \? <View /);
  // The tag shrinks its label rather than pushing past the button.
  const tag = src("AgentsLine.tsx").slice(src("AgentsLine.tsx").indexOf("function LiveTag("));
  assert.match(tag, /<Text numberOfLines=\{1\} style=\{\{ flexShrink: 1,/);
  assert.match(tag, /flexShrink: 1, minWidth: 0, flexDirection: "row"/);
});

test("agents mode: the Full flow body keeps the title row's edge, 16 px wide and 12 px on a phone", () => {
  const line = src("AgentsLine.tsx");
  assert.match(line, /p\.error \? <View style=\{\{ paddingHorizontal: compact \? space\[3\] : space\[4\],/, "the error banner");
  assert.match(line, /style=\{\{ marginHorizontal: compact \? space\[3\] : space\[4\], marginBottom: space\[2\]/, "the booth");
  assert.match(line, /backgroundColor: F\.panel, paddingHorizontal: compact \? space\[3\] : space\[4\], paddingVertical: space\[2\]/, "the Issue history footer");
});

test("agents mode: the switch keeps one single-line height", () => {
  const kit = src("kit.tsx");
  const seg = kit.slice(kit.indexOf("export function Segmented"), kit.indexOf("export function Segmented") + 2000);
  assert.match(seg, /minHeight: 28/);
  assert.match(seg, /<Text numberOfLines=\{1\} style=\{\{ fontSize: type\.body\.fontSize, lineHeight: type\.body\.lineHeight,/);
});

test("agents mode: the title row is taller than its tallest control in either mode", () => {
  // The tallest control is the 40 px touch IconButton (kit.tsx), plus 4 px padding above and below.
  assert.match(src("kit.tsx"), /const size = touch \? 40 : 32;/);
  const m = src("AgentsTitleRow.tsx").match(/AGENTS_TITLE_ROW_HEIGHT = \{ compact: (\d+), wide: (\d+) \}/);
  assert.ok(m, "the row heights are declared");
  for (const h of [Number(m[1]), Number(m[2])]) assert.ok(h >= 40 + 2 * 4, `${h} fits the 40 px button and the padding`);
});

test("agents mode: the APM tab has no Runs panel and no run brief", () => {
  const apm = src("Apm.tsx");
  for (const gone of ["RunSlotsPanel", "useRunsPaging", "TaskBrief", "openRun"]) assert.ok(!apm.includes(gone), `Apm.tsx has no ${gone}`);
});
