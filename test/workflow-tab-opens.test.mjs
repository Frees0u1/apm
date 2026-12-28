// The kit side of the tab open log: the state's tabOpens accessor on both backends, `apm-flow stats --tabs`
// (workflow/lib/tab-stats.mjs) and the follow-up role's permission for it. The records come from the board server
// (server/tab-opens.ts, tested in test/tab-opens.test.ts). The memory backend opens no port, socket or directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { filesState } from "../workflow/lib/engine/state/files.mjs";
import { memoryState } from "../workflow/lib/engine/state/memory.mjs";
import { apmRules } from "../workflow/lib/manifest.mjs";
import { NO_TAB_OPENS, tabsReport } from "../workflow/lib/tab-stats.mjs";
import { PACKAGE_ROOT, cliIn } from "./workflow-cli-helper.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { dayFile } from "../shared/tab-opens.mjs";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const good = (over = {}) => ({
  tab: "Tasks", mode: null, repo: "acme/board", cold: true, first: "live", totalMs: 420, lastDataMs: 300, renderMs: 120,
  rpcs: [{ name: "apm.board.prs", ms: 250, status: "ok" }], subs: [], ...over,
});
const totals = (rs) => rs.map((r) => r.totalMs);

test("state: tabOpens lists the records since a time, oldest first, on the in-memory backend", () => {
  const now = { t: T0 };
  const state = memoryState({ now: () => now.t });
  assert.deepEqual(state.tabOpens.list(), []);
  state.tabOpens.append(good({ totalMs: 1 }));
  now.t += 2 * DAY;
  state.tabOpens.append(good({ totalMs: 2 }));
  assert.deepEqual(totals(state.tabOpens.list()), [1, 2]);
  assert.deepEqual(totals(state.tabOpens.list({ since: T0 + DAY })), [2]);
});

test("state: the files backend reads the day files the server wrote, skips a torn line and a missing folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tab-opens-"));
  try {
    const state = filesState(dir);
    assert.deepEqual(state.tabOpens.list(), []);
    const folder = path.join(dir, "tab-opens");
    fs.mkdirSync(folder);
    const line = (at, totalMs) => `${JSON.stringify({ at: new Date(at).toISOString(), ...good({ totalMs }) })}\n`;
    fs.writeFileSync(path.join(folder, dayFile(T0 - DAY)), `${line(T0 - DAY, 1)}{"at":"torn`);
    fs.writeFileSync(path.join(folder, dayFile(T0)), line(T0, 2));
    fs.writeFileSync(path.join(folder, "notes.txt"), "x");
    assert.deepEqual(totals(state.tabOpens.list()), [1, 2]);
    assert.deepEqual(totals(state.tabOpens.list({ since: T0 })), [2]);
    state.tabOpens.append(good({ totalMs: 3 }));
    assert.equal(state.tabOpens.list().length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stats --tabs: a text table, json, and one line with no records", () => {
  const state = memoryState({ now: () => T0 });
  assert.equal(tabsReport(state), NO_TAB_OPENS);
  assert.deepEqual(JSON.parse(tabsReport(state, { json: true })), { since: null, count: 0, tabs: [] });
  for (const ms of [100, 200, 300, 400]) state.tabOpens.append(good({ totalMs: ms, cold: ms === 100 }));
  const text = tabsReport(state);
  assert.match(text, /4 recorded/);
  // Records with no serverMs (an older board): the server time is unknown.
  assert.match(text, /^tab\s+opens\s+p50 ms\s+p90 ms\s+server p50\s+server p90\s+cold\s+warm\s+kept\s+live$/m);
  assert.match(text, /^Tasks\s+4\s+200\s+400\s+unknown\s+unknown\s+1\s+3\s+0\s+4$/m);
  const json = JSON.parse(tabsReport(state, { json: true, since: T0 - DAY }));
  assert.equal(json.since, new Date(T0 - DAY).toISOString());
  assert.equal(json.tabs[0].p50Ms, 200);
  assert.deepEqual([json.tabs[0].serverP50Ms, json.tabs[0].serverP90Ms, json.tabs[0].serverOpens], [null, null, 0]);
  assert.equal(tabsReport(state, { since: T0 + DAY }), NO_TAB_OPENS);
});

test("stats --tabs: the server time p50 and p90 next to the total, from the largest serverMs of each open", () => {
  const state = memoryState({ now: () => T0 });
  const open = (totalMs, ...servers) => good({ totalMs, rpcs: servers.map((serverMs) => ({ name: "apm.x", ms: 5, status: "ok", serverMs })) });
  state.tabOpens.append(open(1000, 40, 90));
  state.tabOpens.append(open(2000, 10));
  state.tabOpens.append(open(3000, null));
  state.tabOpens.append(good({ totalMs: 4000 }));
  assert.match(tabsReport(state), /^Tasks\s+4\s+2000\s+4000\s+10\s+90\s+/m);
  const json = JSON.parse(tabsReport(state, { json: true }));
  assert.deepEqual([json.tabs[0].serverP50Ms, json.tabs[0].serverP90Ms, json.tabs[0].serverOpens], [10, 90, 2]);
});

test("the follow-up role runs stats --tabs with no ask", () => {
  const { allow, ask } = apmRules("follow-up");
  assert.ok(allow.includes("stats"));
  assert.ok(!ask.includes("stats") && !ask.includes("stats --tabs"));
});

test("stats --tabs on a host with no engine state prints the empty line and creates no state directory", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "tab-opens-state-"));
  try {
    useLocalProfile(PACKAGE_ROOT);
    const r = cliIn(PACKAGE_ROOT, "stats", "--tabs", { XDG_STATE_HOME: state });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), NO_TAB_OPENS);
    assert.equal(r.calls, "");
    assert.deepEqual(fs.readdirSync(state), []);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
