import assert from "node:assert/strict";
import test from "node:test";
import { CONFIG_NOTE, ciWord, ghCi, makeGhCi, parseCpuTime, parseFseventsdPs, probeDelay, report, sample, settingsOf } from "../scripts/host-load-experiment.mjs";

const PS = [
  "  1024 0:01.50 /usr/libexec/logd",
  "  2097152 12:34.56 /System/Library/CoreServices/fseventsd",
  "  500 0:00.10 /bin/zsh",
].join("\n");

// A fake watcher: every write is seen at once, a silent one is never seen.
const fakeWatch = (silent = false) => async ({ onEvent }, use) => {
  try {
    return await use({ writeAll: () => { if (!silent) for (const n of ["p0", "p1", "p2"]) onEvent(n); } });
  } finally {
    fakeWatch.closed = (fakeWatch.closed ?? 0) + 1;
  }
};
const clock = (...times) => { let i = 0; return () => times[Math.min(i++, times.length - 1)]; };

test("parseCpuTime: minutes, hours and days of ps", () => {
  assert.equal(parseCpuTime("0:01.50"), 1.5);
  assert.equal(parseCpuTime("12:34.56"), 754.56);
  assert.equal(parseCpuTime("1:02:03"), 3723);
  assert.equal(parseCpuTime("2-00:00:10"), 172810);
  assert.equal(parseCpuTime("bad"), null);
});

test("parseFseventsdPs: reads rss and CPU of fseventsd with a full path or a bare name; null when absent", () => {
  assert.deepEqual(parseFseventsdPs(PS), { rssMB: 2048, cpuSeconds: 754.56 });
  assert.deepEqual(parseFseventsdPs("  1024 0:01.00 fseventsd"), { rssMB: 1, cpuSeconds: 1 });
  assert.equal(parseFseventsdPs("  1024 0:01.00 /bin/zsh"), null);
  assert.equal(parseFseventsdPs(""), null);
});

test("probeDelay: the time to see 3 events on a fake clock; null on timeout; the watcher always closes", async () => {
  fakeWatch.closed = 0;
  assert.equal(await probeDelay({ watch: fakeWatch(), now: clock(1000, 1042) }), 42);
  assert.equal(await probeDelay({ watch: fakeWatch(true), now: clock(0, 5), timeout: async () => {} }), null);
  assert.equal(fakeWatch.closed, 2);
});

test("sample: one line with the fseventsd figures, the probe, the load and the settings in effect", async () => {
  const lines = [];
  const row = await sample({
    ps: () => PS, watch: fakeWatch(), now: clock(Date.UTC(2026, 11, 28, 10), Date.UTC(2026, 11, 28, 10), Date.UTC(2026, 11, 28, 10)),
    load: () => ({ load5: 3.2, cores: 12 }), config: { capacity: { implementer: 2 }, testSlots: 2, testRunner: "container" },
    append: (file, line) => lines.push([file, line]), file: "samples.jsonl",
  });
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0][1]), row);
  assert.deepEqual(row, {
    at: "2026-12-28T10:00:00.000Z", rssMB: 2048, cpuSeconds: 754.56, probeMs: 0, load5: 3.2, cores: 12,
    capacity: { implementer: 2 }, testSlots: 2, testRunner: "container",
  });
});

test("sample: a probe that times out gives probeMs null; a missing fseventsd gives null figures", async () => {
  const row = await sample({
    ps: () => "", watch: fakeWatch(true), now: clock(0), timeout: async () => {}, load: () => ({ load5: 1, cores: 4 }),
    config: {}, append() {}, file: "s",
  });
  assert.equal(row.probeMs, null);
  assert.equal(row.rssMB, null);
  assert.equal(row.testRunner, "host");
});

// Two samples on a fake clock and a fake config file: the second sample writes the runner that applies then.
test("sample: config() is read for each sample, so a runner switch shows in the next sample", async () => {
  const file = { dispatch: { capacity: { implementer: 2 } }, engine: { hostLoad: { testSlots: 2 } } };
  const lines = [];
  const deps = {
    ps: () => PS, watch: fakeWatch(), now: clock(Date.UTC(2026, 11, 28, 10)), load: () => ({ load5: 1, cores: 4 }),
    config: () => settingsOf(file), append: (_f, line) => lines.push(JSON.parse(line)), file: "s",
  };
  await sample(deps);
  file.testContainer = {};
  file.dispatch.capacity = { implementer: 5 };
  await sample(deps);
  assert.deepEqual(lines.map((r) => r.testRunner), ["host", "container"]);
  assert.deepEqual(lines.map((r) => r.capacity), [{ implementer: 2 }, { implementer: 5 }]);
  assert.equal("note" in lines[0] || "note" in lines[1], false);
});

test("sample: a config that cannot be read gives the last good values and a fixed note; the next sample is normal", async () => {
  let mode = "good";
  let runner = "container";
  const lines = [];
  const deps = {
    ps: () => PS, watch: fakeWatch(), now: clock(Date.UTC(2026, 11, 28, 10)), load: () => ({ load5: 1, cores: 4 }),
    config: () => {
      if (mode === "bad") throw new Error("/home/someone/.config/apm/profile.yml: bad YAML");
      return { capacity: { implementer: 2 }, testSlots: 2, testRunner: runner };
    },
    append: (_f, line) => lines.push(line), file: "s",
  };
  await sample(deps);
  mode = "bad";
  await sample(deps);
  mode = "good";
  runner = "host";
  await sample(deps);
  const rows = lines.map((l) => JSON.parse(l));
  assert.equal(rows[1].testRunner, "container");
  assert.deepEqual(rows[1].capacity, { implementer: 2 });
  assert.equal(rows[1].note, CONFIG_NOTE);
  assert.equal(lines[1].includes("someone"), false);
  assert.equal(rows[2].testRunner, "host");
  assert.equal("note" in rows[2], false);
});

test("sample: a config that fails before any good read gives null settings, the host default and the note", async () => {
  const row = await sample({
    ps: () => "", watch: fakeWatch(), now: clock(0), load: () => ({ load5: 1, cores: 4 }),
    config: () => { throw new Error("x"); }, append() {}, file: "s",
  });
  assert.deepEqual([row.capacity, row.testSlots, row.testRunner, row.note], [null, null, "host", CONFIG_NOTE]);
});

test("ciWord and ghCi: all success is success, one failure is failure, a run in progress or none is null; a failing gh gives null", () => {
  assert.equal(ciWord(["success", "success"]), "success");
  assert.equal(ciWord(["success", "failure"]), "failure");
  assert.equal(ciWord(["success", null]), null);
  assert.equal(ciWord([]), null);
  const gh = (rows) => () => JSON.stringify(rows);
  assert.equal(ghCi("abc", gh([{ status: "completed", conclusion: "success" }])), "success");
  assert.equal(ghCi("abc", gh([{ status: "in_progress", conclusion: "" }])), null);
  assert.equal(ghCi("abc", () => { throw new Error("no network"); }), null);
});

const T = (h) => Date.UTC(2026, 11, 28, h);
const iso = (h) => new Date(T(h)).toISOString();
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function fixture() {
  const samples = [
    { at: iso(1), rssMB: 100, cpuSeconds: 10, probeMs: 20, load5: 2, cores: 12, capacity: { implementer: 2 }, testSlots: 2 },
    { at: iso(3), rssMB: 900, cpuSeconds: 50, probeMs: 80, load5: 6, cores: 12, capacity: { implementer: 2 }, testSlots: 2 },
    { at: iso(5), rssMB: 50, cpuSeconds: 5, probeMs: null, load5: 1, cores: 12, capacity: { implementer: 3 }, testSlots: 2 },
    { at: iso(7), rssMB: 70, cpuSeconds: 15, probeMs: 10, load5: 1, cores: 12, capacity: { implementer: 3 }, testSlots: 2 },
  ];
  const testRuns = [
    { startedAt: T(1), wallMs: 1000, runner: "host", code: 0, signal: null, head: SHA_A, user: "alice", cwd: "/Users/alice/repo" },
    { startedAt: T(2), wallMs: 3000, runner: "host", code: 1, signal: null, head: SHA_B },
    { startedAt: T(6), wallMs: 2000, runner: "host", fallback: "docker at /Users/alice/bin failed on mac-mini.local 10.0.0.7", code: 0, signal: null, head: SHA_A },
    { startedAt: T(6), wallMs: 500, runner: "container", code: 0, signal: null, head: null },
  ];
  const runs = [
    { role: "implementer", ref: { issue: 11 }, result: { status: "awaiting-approval" }, times: { started: iso(1), reported: iso(2), ended: iso(2) } },
    { role: "implementer", ref: { issue: 12 }, result: { status: "needs-user" }, times: { started: iso(2), reported: iso(3), ended: iso(3) } },
    { role: "implementer", ref: { issue: 13 }, result: { status: "awaiting-approval" }, times: { started: iso(3), reported: iso(6), ended: iso(6) } },
    { role: "verifier", ref: { issue: 13 }, result: { status: "pass" }, times: { started: iso(7), ended: iso(8), reported: iso(8) } },
  ];
  return { samples, testRuns, runs, ci: (head) => (head === SHA_A ? "success" : "failure") };
}

test("report: figures for the window before and after the switch, the crossing issues and local against CI", () => {
  const r = report(fixture(), { switchAt: T(4) });
  const { before, after } = r.windows;
  assert.deepEqual(before.fseventsd.rssMB, { first: 100, last: 900, max: 900, growth: 800 });
  assert.deepEqual(before.fseventsd.cpuSeconds, { first: 10, last: 50, growth: 40, restarts: 0 });
  assert.deepEqual(after.fseventsd.cpuSeconds, { first: 5, last: 15, growth: 10, restarts: 0 });
  assert.doesNotMatch(r.text, /restarted/, "a drop across the switch is no restart");
  assert.deepEqual([before.probe.p50, before.probe.p95, before.probe.max, before.probe.timeouts], [20, 80, 80, 0]);
  assert.deepEqual([after.probe.p50, after.probe.max, after.probe.timeouts, after.probe.n], [10, 10, 1, 2]);
  assert.deepEqual([before.fullRuns.n, before.fullRuns.wallMs.p50, before.fullRuns.wallMs.p95], [2, 1000, 3000]);
  assert.deepEqual([after.fullRuns.n, after.fullRuns.container, after.fullRuns.fallbacks], [2, 1, 1]);
  assert.equal(before.load5.avg, 4);
  assert.equal(before.handovers, 1);
  assert.equal(after.handovers, 1);
  assert.deepEqual(r.crossing, [13]);
  assert.deepEqual(before.checked, [{ head: "aaaaaaa", local: "pass", ci: "success" }, { head: "bbbbbbb", local: "fail", ci: "failure" }]);
  assert.equal(before.changed, false);
  assert.equal(after.changed, false);
  assert.match(r.text, /local result against CI of the same head: 2 of 2 agree/);
});

test("report: CPU growth adds the positive steps and counts each decrease as a restart, for each window", () => {
  const f = fixture();
  f.samples = [10, 50, 5, 15].map((cpuSeconds, i) => ({ at: iso(i + 1), rssMB: 1, cpuSeconds, probeMs: 1, load5: 1, cores: 1 }));
  const r = report(f, { switchAt: T(10) });
  assert.deepEqual(r.windows.before.fseventsd.cpuSeconds, { first: 10, last: 15, growth: 50, restarts: 1 });
  assert.match(r.text, /growth 50 \(fseventsd restarted 1 time in this window/);
  f.samples = [7, 7, 7].map((cpuSeconds, i) => ({ at: iso(i + 1), rssMB: 1, cpuSeconds, probeMs: 1, load5: 1, cores: 1 }));
  assert.deepEqual(report(f, { switchAt: T(10) }).windows.before.fseventsd.cpuSeconds, { first: 7, last: 7, growth: 0, restarts: 0 });
  f.samples = [{ at: iso(1), cpuSeconds: 9, rssMB: 1 }, { at: iso(2), cpuSeconds: null, rssMB: 2 }, { at: iso(3), cpuSeconds: 4, rssMB: 3 }];
  const gap = report(f, { switchAt: T(10) }).windows.before.fseventsd;
  assert.deepEqual(gap.cpuSeconds, { first: 9, last: 4, growth: 0, restarts: 1 });
  assert.deepEqual(gap.rssMB, { first: 1, last: 3, max: 3, growth: 2 });
  f.samples = [{ at: iso(1), cpuSeconds: 3, rssMB: 1 }];
  assert.deepEqual(report(f, { switchAt: T(10) }).windows.before.fseventsd.cpuSeconds, { first: 3, last: 3, growth: 0, restarts: 0 });
  f.samples = [];
  assert.deepEqual(report(f, { switchAt: T(10) }).windows.before.fseventsd.cpuSeconds, { first: null, last: null, growth: null, restarts: 0 });
});

// A fake gh: records each call and answers the batch call, or a call for one commit, from the given rows.
function fakeGh({ batch, single = {}, failBatch = false }) {
  const calls = [];
  const runner = (_cmd, args) => {
    calls.push(args);
    if (args.includes("--commit")) {
      const rows = single[args[args.indexOf("--commit") + 1]];
      if (!rows) throw new Error("no such commit");
      return JSON.stringify(rows);
    }
    if (failBatch) throw new Error("no network");
    return JSON.stringify(batch);
  };
  return { calls, runner };
}

test("makeGhCi: one batch call for 200 heads, none without heads; a repeated head is asked once", () => {
  const heads = Array.from({ length: 200 }, (_, i) => String(i).padStart(40, "0"));
  const batch = heads.map((headSha) => ({ headSha, status: "completed", conclusion: "success" }));
  const gh = fakeGh({ batch });
  const ci = makeGhCi(gh.runner);
  const out = report({ samples: [], runs: [], ci, testRuns: heads.flatMap((head, i) => [{ startedAt: T(1) + i, head, code: 0, signal: null }, { startedAt: T(6) + i, head, code: 0, signal: null }]) }, { switchAt: T(4) });
  assert.equal(gh.calls.length, 1);
  assert.deepEqual(gh.calls[0], ["run", "list", "--json", "headSha,status,conclusion", "--limit", "1000"]);
  assert.equal(out.windows.before.checked.length, 200);
  assert.ok(out.windows.after.checked.every((c) => c.ci === "success"));
  const none = fakeGh({ batch: [] });
  report({ samples: [], runs: [], testRuns: [{ startedAt: T(1), code: 0, signal: null, head: null }], ci: makeGhCi(none.runner) }, { switchAt: T(4) });
  assert.equal(none.calls.length, 0);
});

test("makeGhCi: a head that is not in the batch gets one call for its commit; a failed batch does it for every head", () => {
  const gh = fakeGh({ batch: [{ headSha: SHA_A, status: "completed", conclusion: "success" }], single: { [SHA_B]: [{ status: "completed", conclusion: "failure" }] } });
  const ci = makeGhCi(gh.runner);
  assert.equal(ci(SHA_A), "success");
  assert.equal(ci(SHA_B), "failure");
  assert.equal(ci("c".repeat(40)), null, "a failed call for one commit gives unknown");
  assert.deepEqual(gh.calls.map((c) => c.includes("--commit")), [false, true, true]);
  const down = fakeGh({ failBatch: true, single: { [SHA_A]: [{ status: "completed", conclusion: "success" }] } });
  const fallback = makeGhCi(down.runner);
  assert.equal(fallback(SHA_A), "success");
  assert.equal(fallback(SHA_B), null);
  assert.deepEqual(down.calls.map((c) => c.includes("--commit")), [false, true, true]);
  const bad = makeGhCi(() => "not json");
  assert.equal(bad(SHA_A), null);
});

test("ghCiBatch: groups the runs by full head; one run in progress gives unknown with no call for the commit; a failure is a failure", () => {
  const gh = fakeGh({ batch: [
    { headSha: SHA_A, status: "completed", conclusion: "success" }, { headSha: SHA_A, status: "in_progress", conclusion: "" },
    { headSha: SHA_B, status: "completed", conclusion: "success" }, { headSha: SHA_B, status: "completed", conclusion: "failure" },
  ] });
  const ci = makeGhCi(gh.runner);
  assert.equal(ci(SHA_A), null);
  assert.equal(ci(SHA_B), "failure");
  assert.equal(gh.calls.length, 1);
  assert.equal(makeGhCi(() => "{}")(SHA_A), null, "a batch that is not a list falls back");
});

test("report: a window where capacity or testSlots changed is marked; from and to cut the windows", () => {
  const f = fixture();
  f.samples[3] = { ...f.samples[3], testSlots: 4 };
  const r = report(f, { switchAt: T(4) });
  assert.equal(r.windows.after.changed, true);
  assert.match(r.text, /Window after: 2 samples \(CHANGED/);
  assert.doesNotMatch(r.text, /Window before: .*CHANGED/);
  const cut = report(fixture(), { switchAt: T(4), from: T(2), to: T(6) });
  assert.equal(cut.windows.before.samples, 1);
  assert.equal(cut.windows.after.samples, 1);
  assert.equal(cut.windows.before.fullRuns.n, 1);
});

test("report: a CI conclusion that is not known there is counted as without a conclusion", () => {
  const f = fixture();
  f.ci = () => null;
  const r = report(f, { switchAt: T(4) });
  assert.match(r.text, /0 of 0 agree, 2 without a CI conclusion/);
});

test("report: the output holds no user name, host name, absolute path or address", () => {
  const r = report(fixture(), { switchAt: T(4) });
  for (const word of ["alice", "/Users", "mac-mini", "10.0.0.7", "docker at", "cwd", "user"]) assert.ok(!r.text.includes(word), word);
  assert.doesNotMatch(r.text, /\/[A-Za-z]+\//, "no path");
  assert.doesNotMatch(r.text, /\b\d{1,3}(\.\d{1,3}){3}\b/, "no address");
  assert.doesNotMatch(r.text, /\.local\b/);
  assert.doesNotMatch(JSON.stringify(r), /alice|mac-mini|10\.0\.0\.7/);
});
