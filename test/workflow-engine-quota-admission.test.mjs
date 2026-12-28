import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import {
  TURN_ESTIMATE_PCT,
  backlogBudget,
  learnedTurnEstimate,
  refreshBlockedUsage,
  runningTurnEstimate,
  sameQuotaPool,
  usageProviderStatus,
} from "../workflow/lib/engine/quota.mjs";
import { recoveryProviderStatus } from "../workflow/lib/engine/recovery.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { bare, issue, setup } from "./engine-tick-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseCfg = parseConfig(template.replace("[octocat]", "[alice]")).config;
const agyCfg = {
  ...baseCfg,
  dispatch: {
    ...baseCfg.dispatch,
    provider: "agy:gemini",
    providers: ["agy:gemini", "agy:claude-gpt", "claude"],
    roles: {
      implementer: ["agy:gemini", "agy:claude-gpt", "claude"],
      verifier: ["agy:gemini", "claude"],
    },
  },
  quota: {
    enabled: true,
    pausePercent: 90,
    startWorkPercent: 70,
    providers: {
      "agy:gemini": { enabled: true, pausePercent: 90 },
      "agy:claude-gpt": { enabled: true, pausePercent: 90 },
      claude: { enabled: true, pausePercent: 90 },
    },
  },
};

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const makeRun = (id, provider, state = "running", { startedAt = NOW - 2 * MIN, admittedAt = NOW - 2 * MIN, role = "implementer" } = {}) => ({
  ...runs.newRun({ run: id, role, issue: 1, provider }, admittedAt),
  state,
  times: {
    admitted: iso(admittedAt),
    starting: state !== "queued" ? iso(admittedAt) : null,
    started: startedAt != null ? iso(startedAt) : null,
    ended: ["ended", "recorded", "failed", "cancelled"].includes(state) ? iso(NOW - MIN) : null,
    reported: null,
    published: null,
    recorded: null,
    updated: iso(NOW - MIN),
  },
});

const agyUsage = ({ gemini5h = 66, gemini7d = 30, claudeGpt5h = 20, claude5h = 20, fetchedAt = iso(NOW - 5 * MIN), claudeFetchedAt = iso(NOW - 5 * MIN) } = {}) => ({
  v: 1,
  at: iso(NOW),
  providers: {
    antigravity: {
      status: "available",
      fetchedAt,
      windows: [
        { id: "gemini_5h", label: "Gemini 5h", usedPct: gemini5h, resetsAt: iso(NOW + 3 * 3600_000) },
        { id: "gemini_7d", label: "Gemini 7d", usedPct: gemini7d, resetsAt: iso(NOW + 5 * 86400_000) },
        { id: "claude_gpt_5h", label: "Claude/GPT 5h", usedPct: claudeGpt5h, resetsAt: iso(NOW + 3 * 3600_000) },
      ],
      error: null,
    },
    claude: {
      status: "available",
      fetchedAt: claudeFetchedAt,
      windows: [
        { id: "five_hour", label: "5h", usedPct: claude5h, resetsAt: iso(NOW + 3 * 3600_000) },
      ],
      error: null,
    },
  },
});

test("sameQuotaPool isolates agy:gemini vs agy:claude-gpt and maps bare agy to its default gemini pool", () => {
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy:gemini"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy:claude-gpt"), false);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "agy"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy", "agy:gemini"), true);
  assert.equal(sameQuotaPool(agyCfg, "agy:claude-gpt", "agy"), false);
  assert.equal(sameQuotaPool(agyCfg, "agy:gemini", "claude"), false);
  assert.equal(sameQuotaPool(agyCfg, "claude", "claude"), true);
  assert.equal(sameQuotaPool(agyCfg, null, "claude"), false);
});

test("Only a later provider read covers a start", () => {
  const list = [
    makeRun("a", "agy", "ended"),
    makeRun("b", "agy:gemini"),
    makeRun("c", "agy:claude-gpt"),
    makeRun("d", "agy", "failed", { startedAt: null }),
    makeRun("e", "agy", "queued", { startedAt: null }),
  ];
  const count = (time, excludeRun) => runningTurnEstimate(agyCfg,
    { ...agyUsage({ fetchedAt: iso(time) }), at: iso(NOW + MIN) }, "agy:gemini", list, { excludeRun }).pct;
  assert.equal(count(NOW - 2 * MIN), 3 * TURN_ESTIMATE_PCT);
  assert.equal(count(NOW - 2 * MIN, "a"), 10);
  assert.equal(count(NOW - 2 * MIN + 1), 5);
});

test("Exact headroom waits and measured limits do not request a refresh", () => {
  const blocked = new Set();
  const check = (gemini5h, gemini7d = 30) => usageProviderStatus(agyCfg,
    agyUsage({ gemini5h, gemini7d }), NOW, { runs: [], blocked })("agy:gemini", { admission: true });
  assert.equal(check(85).available, false);
  assert.equal(check(84).available, true);
  assert.equal(usageProviderStatus(agyCfg, agyUsage({ gemini5h: 90 }), NOW + 86400_000, { runs: [] })("agy:gemini", { admission: true }).available, true);
  assert.equal(check(90).available, false);
  assert.equal(check(30, 100).available, false);
  assert.equal(blocked.size, 0);
});

// 12 five-minute intervals ending 10 minutes ago: `perInterval` starts on `provider` in each, and the window rising
// `riseEach` points in each interval. Returns { history, runs } (the runs started inside the intervals, ended).
const learnFixture = ({ perInterval = 2, riseEach = 0.8, provider = "agy:gemini", base = 60, windowId = "gemini_5h", state = "ended" } = {}) => {
  const t0 = NOW - 70 * MIN;
  const list = [];
  const rows = [];
  for (let i = 0; i <= 12; i++) rows.push({ at: t0 + i * 5 * MIN, usedPercent: base + i * riseEach });
  for (let i = 1; i <= 12; i++) {
    for (let k = 0; k < perInterval; k++) {
      const run = makeRun(`l${provider}${i}-${k}`, provider, state, { startedAt: t0 + i * 5 * MIN - (k + 1) * MIN });
      run.times.ended = iso(t0 + i * 5 * MIN - (k + 1) * MIN + MIN / 2);
      list.push(run);
    }
  }
  return { history: { v: 1, providers: { antigravity: { windows: { [windowId]: rows } } } }, runs: list };
};
const learn = (history, list) => learnedTurnEstimate(agyCfg, agyUsage({ gemini5h: 73 }), "agy:gemini", list, { history, now: NOW });

test("learnedTurnEstimate divides the rise by the starts, with a 1.5 factor", () => {
  const { history, runs: list } = learnFixture();
  const e = learn(history, list);
  assert.equal(e.source, "learned");
  assert.equal(e.starts, 24);
  assert.ok(Math.abs(e.pct - 0.6) < 1e-9);
  assert.ok(Math.abs(e.rise - 9.6) < 1e-9);
});

test("learnedTurnEstimate: a flat history gets the 0.5% floor, a steep one the 5% cap", () => {
  const flat = learnFixture({ riseEach: 0 });
  assert.equal(learn(flat.history, flat.runs).pct, 0.5);
  const steep = learnFixture({ riseEach: 20, base: 0 });
  const e = learn(steep.history, steep.runs);
  assert.equal(e.pct, TURN_ESTIMATE_PCT);
  assert.equal(e.source, "learned");
});

test("learnedTurnEstimate falls back to 5% for no history, few starts or a short span", () => {
  assert.deepEqual(
    { pct: learn(null, []).pct, source: learn(null, []).source },
    { pct: TURN_ESTIMATE_PCT, source: "default" },
  );
  const few = learnFixture({ perInterval: 0 });
  assert.equal(learn(few.history, few.runs).source, "default");
  const one = learnFixture({ perInterval: 1 });
  assert.equal(learn(one.history, one.runs.slice(0, 9)).source, "default");
  const { history, runs: list } = learnFixture();
  const rows = history.providers.antigravity.windows.gemini_5h;
  history.providers.antigravity.windows.gemini_5h = rows.filter((s) => s.at >= NOW - 35 * MIN);
  assert.equal(learn(history, list).source, "default");
});

test("learnedTurnEstimate counts only runs and windows of the same pool", () => {
  const { history, runs: list } = learnFixture();
  const other = learnFixture({ provider: "agy:claude-gpt", perInterval: 5 });
  const mixed = learn(history, [...list, ...other.runs]);
  assert.deepEqual(mixed, learn(history, list));
  assert.equal(learn(history, other.runs).source, "default");
  const gptWindow = learnFixture({ windowId: "claude_gpt_5h", riseEach: 2 });
  assert.deepEqual(learn(gptWindow.history, gptWindow.runs), { pct: TURN_ESTIMATE_PCT, source: "default", starts: 0, rise: 0, hours: 0 });
});

test("Admission with a learned 0.4% turn is available where the fixed 5% refuses", () => {
  const cfg = { ...agyCfg, quota: { ...agyCfg.quota, providers: { ...agyCfg.quota.providers, "agy:gemini": { enabled: true, pausePercent: 98 } } } };
  const { history, runs: past } = learnFixture();
  const running = [1, 2, 3, 4].map((n) => makeRun(`r${n}`, "agy:gemini"));
  const usage = agyUsage({ gemini5h: 73 });
  const learned = usageProviderStatus(cfg, usage, NOW, { runs: [...past, ...running], history })("agy:gemini", { admission: true });
  assert.equal(learned.available, true);
  const fixed = usageProviderStatus(cfg, usage, NOW, { runs: [...past, ...running] })("agy:gemini", { admission: true });
  assert.equal(fixed.available, false);
  assert.match(fixed.detail, /5%\/turn, default/);
  const tight = { ...cfg, quota: { ...cfg.quota, providers: { ...cfg.quota.providers, "agy:gemini": { enabled: true, pausePercent: 75 } } } };
  const refused = usageProviderStatus(tight, usage, NOW, { runs: [...past, ...running], history: () => history })("agy:gemini", { admission: true });
  assert.equal(refused.available, false);
  assert.match(refused.detail, /estimate 2\.4% \(0\.6%\/turn, learned: 24 starts \+9\.6% in 1h\) \+ next 0\.6% = 76% >= 75%/);
});

test("learnedTurnEstimate counts only completed turns that ended by the last sample", () => {
  const { history, runs: done } = learnFixture();
  const flat = (state) => learnFixture({ riseEach: 0, state }).runs;
  // Failed, lost and cancelled starts have no cost in the rise: they add no start.
  for (const state of ["failed", "lost", "no_report", "cancelled", "running"]) {
    assert.deepEqual(learn(history, [...done, ...flat(state).map((r) => ({ ...r, run: `x-${r.run}` }))]), learn(history, done), state);
  }
  // A turn still running at the last sample (or ended after it) adds no start.
  const late = done.map((r) => ({ ...r, run: `late-${r.run}`, times: { ...r.times, ended: iso(NOW - MIN) } }));
  assert.deepEqual(learn(history, [...done, ...late]), learn(history, done));
  assert.equal(learn(history, late).source, "default");
});

test("A wait with the learned turn cost lifts by itself when a later read covers the starts", () => {
  const cfg = { ...agyCfg, quota: { ...agyCfg.quota, providers: { ...agyCfg.quota.providers, "agy:gemini": { enabled: true, pausePercent: 75 } } } };
  const { history, runs: past } = learnFixture();
  const running = [1, 2, 3, 4].map((n) => makeRun(`w${n}`, "agy:gemini"));
  const status = (fetchedAt) => usageProviderStatus(cfg, agyUsage({ gemini5h: 73, fetchedAt }), NOW, { runs: [...past, ...running], history })("agy:gemini", { admission: true });
  assert.equal(status(iso(NOW - 5 * MIN)).available, false);
  assert.equal(status(iso(NOW - MIN)).available, true);
});

test("Backlog budget uses the learned turn cost when it gets the history", () => {
  const cfg = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, roles: { ...agyCfg.dispatch.roles, implementer: ["agy:gemini"] }, backlog: { ...agyCfg.dispatch.backlog, enabled: true, quotaPercent: 80 } },
    quota: { ...agyCfg.quota, startWorkPercent: null },
  };
  const { history, runs: past } = learnFixture();
  const running = [1, 2, 3, 4].map((n) => makeRun(`b${n}`, "agy:gemini"));
  const usage = agyUsage({ gemini5h: 73 });
  assert.equal(backlogBudget(cfg, usage, NOW, { runs: [...past, ...running], history }).ok, true);
  assert.equal(backlogBudget(cfg, usage, NOW, { runs: [...past, ...running] }).ok, false);
});

test("Failed requests have a persistent per-pool retry interval", async (t) => {
  const { engine, mem, advance } = setup(t);
  engine.config = agyCfg;
  const calls = [];
  mem.usage = ({ force }) => {
    calls.push(force);
    throw new Error("offline");
  };
  const refresh = (targets) => refreshBlockedUsage({ ...engine }, new Set(targets));
  await refresh(["agy", "agy:gemini"]);
  advance(59_999);
  await refresh(["agy:gemini", "agy:claude-gpt"]);
  await refresh(["agy:claude-gpt"]);
  advance(1);
  await refresh(["agy:gemini", "agy:claude-gpt"]);
  await refresh(["claude"]);
  await refreshBlockedUsage({ ...engine, dryRun: true }, new Set(["codex"]));
  assert.deepEqual(calls, [["antigravity"], ["antigravity"], ["antigravity"], ["claude"]]);
});

test("Five starts on one read and a targeted refresh for the sixth", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(10, ["Ready"]), issue(11, ["Ready"]), issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"]), issue(15, ["Ready"])],
  });
  const T0 = engine.now();
  engine.config = {
    ...agyCfg,
    quota: { ...agyCfg.quota, startWorkPercent: 90 },
    dispatch: { ...agyCfg.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: { implementer: ["agy:gemini"] }, capacity: { implementer: 6 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 64, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });

  const usage = mem.usage.bind(mem);
  const requests = [];
  mem.usage = (opts) => {
    if (opts.force) requests.push(opts.force);
    return usage(opts);
  };
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 5);
  assert.equal(t1.refused.length, 1);
  assert.ok(t1.refused.every((r) => r.reasons.some((s) => /clears by itself/.test(s))));

  assert.deepEqual(requests, [["antigravity"]], JSON.stringify(t1.errors));
  // Multi-tick hold: 30s later, same fetchedAt (even though usage.at advances) -> still held.
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(t2.started.length, 0, "second tick before fetchedAt update holds remaining burst");

  assert.equal(requests.length, 1);

  const pStatus = recoveryProviderStatus(engine, engine.now());
  assert.equal(pStatus("agy:gemini", { startWork: false, admission: true }).available, false);
  assert.equal(pStatus("agy:gemini", { startWork: false, admission: true, resumeRun: t1.started[0].run }).available, true, "resumeRun exempt from quota estimates");

  const forcedCtx = gatherAdmitContext(engine.config, dir, {
    state: engine.state,
    job: { role: "implementer", issue: 15, force: true },
    now: engine.now(),
    issue: issue(15, ["Ready"]),
    providerStatus: pStatus,
  });
  assert.equal(admit({ role: "implementer", issue: 15, force: true }, forcedCtx).ok, true, "--force exempt from quota estimates");

  advance(30_000);
  mem.usage = (opts) => {
    if (opts.force) {
      requests.push(opts.force);
      const report = usage(opts);
      report.providers[0].fetchedAt = iso(engine.now());
      return report;
    }
    return null;
  };
  assert.equal((await tick(engine)).started.length, 0);
  assert.equal(requests.length, 2);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1, "fetchedAt update releases one more start");
});

test("quota estimates in mixed profile: second job in a burst falls back to another available provider", async (t) => {
  const { mem, engine } = setup(t, {
    issues: [issue(20, ["Ready"]), issue(21, ["Ready"])],
  });
  const T0 = engine.now();
  engine.config = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, capacity: { implementer: 5 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [
          { id: "gemini_5h", label: "Gemini 5h", usedPct: 62, resetsAt: iso(T0 + 3 * 3600_000) },
          { id: "claude_gpt_5h", label: "Claude/GPT 5h", usedPct: 20, resetsAt: iso(T0 + 3 * 3600_000) },
        ],
        error: null,
      },
      {
        providerId: "claude",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "five_hour", label: "5h", usedPct: 25, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });

  const t1 = await tick(engine);
  assert.equal(t1.started.length, 2, "second job falls back to agy:claude-gpt instead of stalling");
  const startedProviders = t1.started.map((s) => runs.readRun(engine.state, s.run).provider);
  assert.deepEqual(startedProviders, ["agy:gemini", "agy:claude-gpt"]);
});

test("launcher-less dry-run / extraRuns: in-tick admissions trigger quota estimates without creating registry runs", async (t) => {
  const { dir, mem, engine } = setup(t, {
    launcher: false,
    prs: [bare(30, 12), bare(31, 13)],
  });
  const T0 = engine.now();
  engine.config = {
    ...agyCfg,
    dispatch: { ...agyCfg.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: { verifier: ["agy:gemini"] }, capacity: { verifier: 4 } },
  };
  mem.setUsage({
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        fetchedAt: iso(T0 - 2 * MIN),
        windows: [{ id: "gemini_5h", label: "Gemini 5h", usedPct: 82, resetsAt: iso(T0 + 3 * 3600_000) }],
        error: null,
      },
    ],
  });
  enqueueJobs(dir, [
    { role: "verifier", issue: 12, pr: 30 },
    { role: "verifier", issue: 13, pr: 31 },
  ], T0);
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 1, "first verifier admitted, second held via extraRuns");
  assert.equal(t1.refused.length, 1);
  assert.match(t1.refused[0].reasons.join("; "), /clears by itself/);
});

const seedStarted = (engine, id, provider) => {
  const T0 = engine.now();
  runs.createRun(engine.state, makeRun(id, provider, "running", { startedAt: T0 - MIN, admittedAt: T0 - MIN }), T0);
};

const mixedUsage = (T0, claudeGpt5h) => ({
  providers: [{
    providerId: "antigravity",
    status: "available",
    fetchedAt: iso(T0 - 2 * MIN),
    windows: [
      { id: "gemini_5h", label: "Gemini 5h", usedPct: 20, resetsAt: iso(T0 + 3 * 3600_000) },
      { id: "claude_gpt_5h", label: "Claude/GPT 5h", usedPct: claudeGpt5h, resetsAt: iso(T0 + 3 * 3600_000) },
    ],
    error: null,
  }],
});

const trackRequests = (mem) => {
  const requests = [];
  const usage = mem.usage.bind(mem);
  mem.usage = (opts) => {
    if (opts.force) requests.push(opts.force);
    return usage(opts);
  };
  return requests;
};

const poolConfig = (providers, extra = {}) => ({
  ...agyCfg,
  dispatch: { ...agyCfg.dispatch, providers, roles: { implementer: providers }, capacity: { implementer: 5 }, ...extra },
});

test("A start on one pool forces no refresh of another pool that the estimate holds back", async (t) => {
  const { mem, engine } = setup(t, { issues: [issue(10, ["Ready"])] });
  engine.config = poolConfig(["agy:gemini", "agy:claude-gpt"]);
  mem.setUsage(mixedUsage(engine.now(), 61));
  seedStarted(engine, "seed-claude-gpt", "agy:claude-gpt");
  const requests = trackRequests(mem);
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1);
  assert.deepEqual(requests, [], "the job started on the free pool");
});

test("A job refused for quota refreshes the pool that the estimate holds back", async (t) => {
  const { mem, engine } = setup(t, { issues: [issue(10, ["Ready"])] });
  engine.config = poolConfig(["agy:claude-gpt"]);
  mem.setUsage(mixedUsage(engine.now(), 61));
  seedStarted(engine, "seed-claude-gpt", "agy:claude-gpt");
  const requests = trackRequests(mem);
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  assert.equal(t1.refused.length, 1, JSON.stringify(t1.refused));
  assert.deepEqual(requests, [["antigravity"]], JSON.stringify(t1.refused));
});

test("A job that role capacity also refuses forces no refresh of an estimate-held pool", async (t) => {
  const { mem, engine } = setup(t, { issues: [issue(10, ["Ready"])] });
  engine.config = { ...poolConfig(["agy:claude-gpt"]), dispatch: { ...poolConfig(["agy:claude-gpt"]).dispatch, capacity: { implementer: 1 } } };
  mem.setUsage(mixedUsage(engine.now(), 61));
  seedStarted(engine, "seed-claude-gpt", "agy:claude-gpt");
  const requests = trackRequests(mem);
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  assert.ok(t1.refused.some((r) => r.reasons.some((s) => /capacity/.test(s)) && r.reasons.some((s) => /quota|provider available/.test(s))), JSON.stringify(t1.refused));
  assert.deepEqual(requests, [], "a fresh read would not free the slot");
});

test("Backlog with no candidate forces no refresh", async (t) => {
  const { mem, engine } = setup(t, { issues: [] });
  engine.config = poolConfig(["agy:claude-gpt"], { backlog: { ...agyCfg.dispatch.backlog, enabled: true, quotaPercent: 70 } });
  mem.setUsage(mixedUsage(engine.now(), 61));
  seedStarted(engine, "seed-claude-gpt", "agy:claude-gpt");
  const requests = trackRequests(mem);
  await tick(engine);
  assert.deepEqual(requests, [], "no Backlog issue waits on a fresh read");
});
