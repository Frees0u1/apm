// The board's engine host with fake timers and a fake tick: one engine per repository, each on its own interval,
// errors kept per repository, hook nudges (docs/architecture-v2/03 sections 3.1 and 3.5).
import assert from "node:assert/strict";
import test from "node:test";
import { createEngineHost, parseTick, runCli, type HostTick } from "../server/engine-host.ts";

function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => (timers.set(++seq, { at: now + ms, fn }), seq),
    clearTimer: (h: unknown) => void timers.delete(h as number),
    // Runs every timer due by now + ms, in time order, letting each tick's promises settle.
    async advance(ms: number) {
      const end = now + ms;
      for (let i = 0; i < 10; i++) await Promise.resolve();
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
      now = end;
    },
  };
}

function setup(results: Record<string, () => HostTick | Promise<HostTick>>, repos = Object.keys(results)) {
  const clock = fakeClock();
  const ticks: string[] = [];
  const logs: string[] = [];
  let list = repos;
  const host = createEngineHost({
    repos: async () => list,
    checkoutOf: async (repo) => (repo === "acme/none" ? null : `/src/${repo}`),
    tick: async (checkout) => {
      const repo = checkout.replace("/src/", "");
      ticks.push(repo);
      return results[repo]();
    },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: (m) => logs.push(m),
    nudgeMs: 2_000, syncMs: 60_000,
  });
  return { host, clock, ticks, logs, setRepos: (r: string[]) => (list = r) };
}

// The tests below that are not about the minimum gap run with no gap (health.minTickGapSeconds: 0), as before the gap existed.
const ok = (intervalSeconds = 30, minTickGapSeconds = 0): HostTick => ({ errors: [], health: { intervalSeconds, minTickGapSeconds } });

test("engine host: each repository ticks on its own interval; a failing one never stalls another", async () => {
  const { host, clock, ticks, logs } = setup({
    "acme/a": () => ok(30),
    "acme/b": () => { throw new Error("no active local profile"); },
    "acme/c": () => ok(10),
    "acme/none": () => ok(),
  });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(ticks.sort(), ["acme/a", "acme/b", "acme/c"]);
  const st = Object.fromEntries(host.status().map((s) => [s.repo, s]));
  assert.equal(st["acme/a"].error, null);
  assert.equal(st["acme/b"].error, "no active local profile");
  assert.equal(st["acme/none"].error, "no local checkout of acme/none on this host");
  assert.ok(logs.some((l) => l.includes("acme/b: no active local profile")));
  ticks.length = 0;
  await clock.advance(30_000);
  // c every 10 s, a and b (after an error: the default) every 30 s.
  assert.equal(ticks.filter((r) => r === "acme/c").length, 3);
  assert.equal(ticks.filter((r) => r === "acme/a").length, 1);
  assert.equal(ticks.filter((r) => r === "acme/b").length, 1);
  void host.stop();
});

test("engine host: a step error is the repository's error; a nudge ticks early; a removed repository stops", async () => {
  const { host, clock, ticks, setRepos } = setup({
    "acme/a": () => ({ errors: [{ step: "snapshot", error: "gh: 502" }], health: { intervalSeconds: 30, minTickGapSeconds: 0 } }),
    "acme/b": () => ok(30),
  });
  await host.start();
  await clock.advance(0);
  assert.equal(host.status().find((s) => s.repo === "acme/a")?.error, "snapshot: gh: 502");
  ticks.length = 0;
  await clock.advance(5_000);
  assert.equal(ticks.length, 0);
  host.nudge();
  await clock.advance(2_000);
  assert.deepEqual(ticks.sort(), ["acme/a", "acme/b"]);
  setRepos(["acme/b"]);
  await clock.advance(60_000); // the next read of the settings
  ticks.length = 0;
  await clock.advance(120_000);
  assert.ok(!ticks.includes("acme/a"));
  assert.ok(ticks.includes("acme/b"));
  assert.deepEqual(host.status().map((s) => s.repo), ["acme/b"]);
  void host.stop();
  ticks.length = 0;
  await clock.advance(120_000);
  assert.deepEqual(ticks, []);
});

test("engine host: a nudge during a tick ticks again right after it", async () => {
  let release: () => void = () => {};
  let first = true;
  const { host, clock, ticks } = setup({
    "acme/a": () => (first ? ((first = false), new Promise<HostTick>((r) => (release = () => r(ok(30))))) : ok(30)),
  });
  await host.start();
  await clock.advance(0);
  assert.equal(host.status()[0].running, true);
  host.nudge();
  release();
  await clock.advance(0);
  await clock.advance(2_000);
  assert.equal(ticks.length, 2);
  void host.stop();
});

// A host whose ticks take no time on the fake clock; `gap` is what the CLI reports as engine.minTickGapSeconds (undefined: an older CLI).
function gapHost(gap: number | undefined, fail = () => false) {
  const clock = fakeClock();
  const calls: string[] = [];
  const broker: number[] = [];
  const host = createEngineHost({
    repos: async () => ["acme/a"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async (_checkout, opts) => {
      calls.push(`${clock.now()}:${opts?.snapshotMaxAgeSec ?? 0}`);
      if (fail()) throw new Error("tick failed");
      return { errors: [], health: { intervalSeconds: 30, ...(gap === undefined ? {} : { minTickGapSeconds: gap }) } };
    },
    broker: async () => void broker.push(clock.now()),
    snapshotMaxAgeSec: () => 600,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 600_000, refreshMinMs: 0,
  });
  return { host, clock, calls, broker };
}

test("engine host: no tick starts sooner than the minimum gap after the last one ended, after a success and after a failure (#2021)", async () => {
  let failing = false;
  const { host, clock, calls } = gapHost(10, () => failing);
  await host.start();
  await clock.advance(0);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[0]), ["0"]); // the first tick starts at once
  await clock.advance(3_000);
  host.nudge("acme/a");
  await clock.advance(6_999);
  assert.equal(calls.length, 0); // a nudge 3 s after the tick waits for 10 s
  await clock.advance(1);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[0]), ["10000"]);
  failing = true;
  host.nudge("acme/a");
  await clock.advance(2_000);
  assert.equal(calls.length, 0);
  await clock.advance(8_000);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[0]), ["20000"]); // the failed tick at 20 s
  host.nudge("acme/a");
  await clock.advance(9_999);
  assert.equal(calls.length, 0); // a failed tick counts too
  await clock.advance(1);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[0]), ["30000"]);
  void host.stop();
});

test("engine host: nudges inside the gap, also during a running tick, cause one tick at the gap's end (#2021)", async () => {
  const clock = fakeClock();
  const calls: number[] = [];
  let release: () => void = () => {};
  let hold = false;
  const host = createEngineHost({
    repos: async () => ["acme/a"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async () => {
      calls.push(clock.now());
      if (hold) await new Promise<void>((done) => { release = done; });
      return ok(30, 10);
    },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 600_000,
  });
  await host.start();
  await clock.advance(0);
  calls.length = 0;
  for (let i = 0; i < 5; i++) { host.nudge("acme/a"); await clock.advance(1_000); }
  assert.deepEqual(calls, []);
  await clock.advance(5_000);
  assert.deepEqual(calls.splice(0), [10_000]); // five nudges, one tick, at the end of the gap
  // A nudge during a running tick: the next tick is a gap after that tick ended.
  hold = true;
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0), [40_000]); // the routine tick, 30 s after the one at 10 s
  host.nudge("acme/a");
  host.nudge("acme/a");
  await clock.advance(4_000);
  hold = false;
  release();
  await clock.advance(0);
  assert.deepEqual(calls, []);
  await clock.advance(9_999);
  assert.deepEqual(calls, []);
  await clock.advance(1);
  assert.deepEqual(calls.splice(0), [54_000]);
  void host.stop();
});

test("engine host: a refresh nudge inside the gap is still a forced refresh on the coalesced tick; the broker is not delayed (#2021)", async () => {
  const { host, clock, calls, broker } = gapHost(10);
  await host.start();
  await clock.advance(0);
  calls.length = 0;
  await clock.advance(1_000);
  host.nudge("acme/a", { refreshGithub: true });
  host.nudge("acme/a");
  host.brokerNow("acme/a");
  await clock.advance(100);
  assert.deepEqual(broker, [1_050]); // the gap does not hold the broker: its pass ran after its own 50 ms
  await clock.advance(8_900);
  assert.deepEqual(calls, ["10000:0"]); // forced: no snapshotMaxAgeSec
  void host.stop();
});

test("engine host: a gap of 0 keeps the 2 s nudge; a CLI without the field gets the 10 s default and keeps the last known gap (#2021)", async () => {
  const zero = gapHost(0);
  await zero.host.start();
  await zero.clock.advance(0);
  zero.calls.length = 0;
  zero.host.nudge("acme/a");
  await zero.clock.advance(2_000);
  assert.equal(zero.calls.length, 1);
  void zero.host.stop();
  const old = gapHost(undefined);
  await old.host.start();
  await old.clock.advance(0);
  old.calls.length = 0;
  old.host.nudge("acme/a");
  await old.clock.advance(9_999);
  assert.equal(old.calls.length, 0);
  await old.clock.advance(1);
  assert.equal(old.calls.length, 1);
  void old.host.stop();
});

test("engine host: with live webhooks routine ticks reuse the cached snapshot; a repository nudge with refreshGithub forces one for that repository only", async () => {
  const clock = fakeClock();
  const calls: string[] = [];
  const host = createEngineHost({
    repos: async () => ["acme/a", "acme/b", "acme/c"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async (checkout, opts) => (calls.push(`${checkout.replace("/src/", "")}:${opts?.snapshotMaxAgeSec ?? 0}`), ok(30)),
    snapshotMaxAgeSec: (repo) => (repo === "acme/c" ? 0 : 600),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 60_000, refreshMinMs: 0,
  });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(calls.splice(0), ["acme/a:0", "acme/b:0", "acme/c:0"]); // first tick of a repository always refreshes
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0), ["acme/a:600", "acme/b:600", "acme/c:0"]); // routine tick: cache, but not for c (no deliveries)
  host.nudge("acme/a", { refreshGithub: true });
  await clock.advance(2_000);
  assert.deepEqual(calls.splice(0), ["acme/a:0"]); // webhook for a: forced refresh, b untouched
  host.nudge("acme/a"); // the agent's turn ends right after the delivery: a plain nudge
  await clock.advance(2_000);
  assert.deepEqual(calls.splice(0), ["acme/a:600"]); // it does not use up the promised re-read
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0).sort(), ["acme/a:0", "acme/b:600", "acme/c:0"]); // the first tick 10 s after the delivery reads again, once
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0).sort(), ["acme/a:600", "acme/b:600", "acme/c:0"]);
  void host.stop();
});

test("engine host: forced refreshes come at most once a minute; deliveries inside the window share the next one (#298)", async () => {
  const clock = fakeClock();
  const calls: string[] = [];
  const host = createEngineHost({
    repos: async () => ["acme/a"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async (_checkout, opts) => (calls.push(`${clock.now()}:${opts?.snapshotMaxAgeSec ?? 0}`), ok(30)),
    snapshotMaxAgeSec: () => 600,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 600_000, refreshMinMs: 60_000,
  });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[1]), ["0"]); // the first tick refreshes
  // A burst of deliveries: the ticks still run (permissions, routing), on the cache, at 2 s and the routine 32 s ...
  for (let i = 0; i < 5; i++) host.nudge("acme/a", { refreshGithub: true });
  await clock.advance(59_000);
  assert.deepEqual(calls.splice(0), ["2000:600", "32000:600"]);
  // ... and the refresh they asked for comes once, when the minute since the last one is up.
  await clock.advance(1_000);
  assert.deepEqual(calls.splice(0), ["60000:0"]);
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0), ["90000:600"], "nothing pending: a routine tick uses the cache");
  void host.stop();
});

test("engine host: a signal nudge refreshes after the shorter limit; a plain one still waits the minute; urgent is cleared", async () => {
  const clock = fakeClock();
  const calls: string[] = [];
  let gate: (() => void) | null = null;
  let hold = false;
  const host = createEngineHost({
    repos: async () => ["acme/a"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async (_checkout, opts) => {
      calls.push(`${clock.now()}:${opts?.snapshotMaxAgeSec ?? 0}`);
      if (hold) await new Promise<void>((done) => { gate = done; });
      return ok(30);
    },
    snapshotMaxAgeSec: () => 600,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 600_000, refreshMinMs: 60_000, signalRefreshMinMs: 10_000,
  });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(calls.splice(0), ["0:0"]);
  // Several signal nudges inside the window share one refresh, 10 s after the last one, not 60 s.
  for (let i = 0; i < 3; i++) host.nudge("acme/a", { refreshGithub: true, signal: true });
  await clock.advance(9_000);
  assert.deepEqual(calls.splice(0), ["2000:600"]);
  await clock.advance(1_000);
  assert.deepEqual(calls.splice(0), ["10000:0"]);
  // urgent was cleared: a plain refresh nudge now waits the full minute.
  host.nudge("acme/a", { refreshGithub: true });
  await clock.advance(49_000);
  assert.deepEqual(calls.splice(0).map((c) => c.split(":")[1]), ["600", "600"]);
  await clock.advance(11_000);
  assert.deepEqual(calls.splice(0), ["70000:0"]);
  // A signal nudge during a running tick refreshes right after it, once the 10 s limit is over.
  hold = true;
  await clock.advance(30_000);
  assert.deepEqual(calls.splice(0), ["100000:600"]);
  host.nudge("acme/a", { refreshGithub: true, signal: true });
  hold = false;
  (gate as (() => void) | null)?.();
  await clock.advance(5_000);
  assert.deepEqual(calls.splice(0), ["100000:0"]);
  void host.stop();
});

function signalHost(opts: { fail?: () => HostTick | null } = {}) {
  const clock = fakeClock();
  const calls: string[] = [];
  const host = createEngineHost({
    repos: async () => ["acme/a"],
    checkoutOf: async (repo) => `/src/${repo}`,
    tick: async (_checkout, o) => {
      calls.push(`${clock.now()}:${o?.snapshotMaxAgeSec ?? 0}`);
      return opts.fail?.() ?? ok(30);
    },
    snapshotMaxAgeSec: () => 600,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
    nudgeMs: 2_000, syncMs: 6_000_000, refreshMinMs: 60_000, signalRefreshMinMs: 10_000,
  });
  return { host, clock, calls };
}

test("engine host: the re-read after a signal keeps the signal limit (#634)", async () => {
  const { host, clock, calls } = signalHost();
  await host.start();
  await clock.advance(0);
  await clock.advance(20_000);
  calls.splice(0);
  host.nudge("acme/a", { refreshGithub: true, signal: true });
  await clock.advance(30_000);
  // The nudged tick refreshes at 22 s; its re-read is due 10 s after the delivery and comes at 32 s, not a minute after 22 s.
  assert.deepEqual(calls.filter((c) => c.endsWith(":0")).map((c) => c.split(":")[0]), ["22000", "32000"]);
  void host.stop();
});

test("engine host: a forced read whose snapshot failed is asked for again, and a rate limit is not (#634)", async () => {
  let mode: "snapshot" | "rate" | "ok" = "snapshot";
  const { host, clock, calls } = signalHost({
    fail: () => (mode === "ok" ? null : { errors: [{ step: "snapshot", error: mode === "rate" ? "rate limited until 2099" : "GraphQL 502" }], health: { intervalSeconds: 30 } }),
  });
  await host.start();
  await clock.advance(0); // first tick refreshes and fails
  mode = "ok";
  await clock.advance(60_000);
  assert.ok(calls.filter((c) => c.endsWith(":0")).length >= 2, "the failed first read is repeated");
  void host.stop();
  const rate = signalHost({ fail: () => ({ errors: [{ step: "snapshot", error: "rate limited until 2099" }], health: { intervalSeconds: 30 } }) });
  await rate.host.start();
  await rate.clock.advance(0);
  await rate.clock.advance(50_000);
  assert.equal(rate.calls.filter((c) => c.endsWith(":0")).length, 1, "a rate limit is the engine's own back-off");
  void rate.host.stop();
});

test("engine host: only a few signal refreshes get the short limit in a window (#634)", async () => {
  const { host, clock, calls } = signalHost();
  await host.start();
  await clock.advance(0);
  calls.splice(0);
  // A CI storm: a signal every 11 s for 5 minutes. The short limit serves at most URGENT_MAX of them; the rest wait the minute.
  for (let i = 0; i < 27; i++) {
    host.nudge("acme/a", { refreshGithub: true, signal: true });
    await clock.advance(11_000);
  }
  const fresh = calls.filter((c) => c.endsWith(":0")).length;
  assert.ok(fresh < 27 / 2, `${fresh} refreshes in 5 min is bounded`);
  void host.stop();
});

test("engine host: a stop while the settings are read adds no repository", async () => {
  const clock = fakeClock();
  let answer: (r: string[]) => void = () => {};
  const host = createEngineHost({
    repos: () => new Promise<string[]>((r) => (answer = r)),
    checkoutOf: async () => "/src/x",
    tick: async () => ok(),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {},
  });
  const started = host.start();
  void host.stop();
  answer(["acme/a"]);
  await started;
  assert.deepEqual(host.status(), []);
});

test("engine host: the tick's JSON is read even when it exited 1; otherwise stderr's last line is the error", () => {
  assert.deepEqual(parseTick(JSON.stringify({ errors: [{ step: "fill", error: "x" }] })).errors, [{ step: "fill", error: "x" }]);
  assert.throws(() => parseTick("", "warning\napm-flow: could not connect to the Paseo daemon: ECONNREFUSED\n"), /could not connect to the Paseo daemon/);
  assert.throws(() => parseTick("not json"), /printed no result/);
});

test("engine host: runEngineTick runs the CLI's tick with --paseo --json in the checkout", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runEngineTick } = await import("../server/engine-host.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-host-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(cli, "console.log(JSON.stringify({ errors: [{ step: 'fill', error: process.argv.slice(2).join(' ') + ' in ' + process.cwd() }], health: { intervalSeconds: 45 } })); process.exit(1);\n");
  const r = await runEngineTick(dir, cli);
  assert.equal(r.health?.intervalSeconds, 45);
  assert.equal(r.errors[0].error, `engine tick --paseo --json in ${fs.realpathSync(dir)}`);
});

test("engine host: permission requests coalesce into one broker pass within 50 ms; none during a pass is lost", async () => {
  const clock = fakeClock();
  const passes: string[] = [];
  let release: () => void = () => {};
  const host = createEngineHost({
    repos: async () => ["acme/a"], checkoutOf: async () => "/src/acme/a",
    tick: async () => ({ errors: [] }),
    broker: async (c) => { passes.push(c); await new Promise<void>((r) => (release = r)); },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {}, nudgeMs: 2_000, syncMs: 60_000,
  });
  await host.start();
  await clock.advance(1);
  host.brokerNow("acme/a");
  host.brokerNow("acme/a");
  await clock.advance(49);
  assert.equal(passes.length, 0);
  await clock.advance(2);
  assert.equal(passes.length, 1);
  host.brokerNow("acme/a"); // arrives during the pass
  release();
  await clock.advance(60);
  assert.equal(passes.length, 2);
  release();
  void host.stop();
});

test("engine host: stop() runs a broker pass that is still in its 50 ms window, and waits for it", async () => {
  const clock = fakeClock();
  const passes: string[] = [];
  let release: () => void = () => {};
  const host = createEngineHost({
    repos: async () => ["acme/a"], checkoutOf: async () => "/src/acme/a",
    tick: async () => ({ errors: [] }),
    broker: async (c) => { passes.push(c); await new Promise<void>((r) => (release = r)); },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {}, nudgeMs: 2_000, syncMs: 60_000,
  });
  await host.start();
  await clock.advance(1);
  host.brokerNow("acme/a");
  let stopped = false;
  const done = host.stop().then(() => { stopped = true; });
  await clock.advance(0);
  assert.equal(passes.length, 1, "the pass ran at once, not after the window");
  assert.equal(stopped, false, "stop waits for it");
  release();
  await done;
  assert.equal(stopped, true);
});

test("engine host: repeated identical errors are logged once with a repeat count on recovery", async () => {
  let fail = true;
  const { host, clock, logs } = setup({
    "acme/a": () => (fail ? { errors: [{ step: "snapshot", error: "gh api graphql failed (exit 1): HTTP 502" }], health: { intervalSeconds: 10 } } : ok(10)),
  });
  await host.start();
  await clock.advance(0);
  await clock.advance(10_000);
  await clock.advance(10_000);
  assert.equal(logs.filter((l) => l.includes("HTTP 502")).length, 1);
  fail = false;
  await clock.advance(10_000);
  assert.ok(logs.some((l) => l.includes("recovered (previous error repeated 3 times)")));
  void host.stop();
});

test("engine host: logs skills drift objects by their detail, never [object Object]", async () => {
  const clock = fakeClock();
  const logs: string[] = [];
  const host = createEngineHost({
    repos: async () => ["acme/widgets"],
    checkoutOf: async () => "/repo",
    tick: async () => ({
      errors: [],
      health: {
        intervalSeconds: 30,
        cliVersion: "0.7.0",
        skillsDrift: [
          { provider: "agy", scope: "user", count: 3, installed: "0.7.0", cli: "0.7.1", detail: "agy: built for 0.7.0, CLI is 0.7.1 (apm-flow skills update --provider agy --scope user)" },
          { provider: "codex", scope: "user", count: 1, installed: "0.7.0", cli: "0.7.1" },
        ],
      },
    }),
    pluginVersion: "0.7.0",
    expectedVersion: () => "0.7.0",
    log: (m) => logs.push(m),
    ...clock,
  });
  await host.start();
  await clock.advance(0);
  const line = logs.find((l) => /engine acme\/widgets: version drift/.test(l)) ?? "";
  assert.doesNotMatch(line, /\[object Object\]/);
  assert.match(line, /agy: built for 0\.7\.0.*apm-flow skills update --provider agy/);
  assert.match(line, /codex \(0\.7\.0 != 0\.7\.1\)/);
  void host.stop();
});

test("engine host: logs deduplicated version and skills drift on startup and ticks", async () => {
  const clock = fakeClock();
  const logs: string[] = [];
  let health: HostTick["health"] = { intervalSeconds: 30, cliVersion: "0.7.0", skillsDrift: ["agy: built for 0.7.1, CLI is 0.7.0"] };
  const host = createEngineHost({
    repos: async () => ["acme/widgets"],
    checkoutOf: async () => "/repo",
    tick: async () => ({ errors: [], health }),
    pluginVersion: "0.7.0",
    expectedVersion: () => "0.7.1",
    log: (m) => logs.push(m),
    ...clock,
  });

  await host.start();
  await clock.advance(0);
  assert.equal(logs.filter((l) => /engine host: version drift/.test(l)).length, 1);
  assert.equal(logs.filter((l) => /engine acme\/widgets: version drift/.test(l)).length, 1);
  // The plugin's loaded code against its own disk asks for a reload; a tick's skills drift names its fix in the detail.
  assert.ok(logs.find((l) => /engine host: version drift/.test(l))?.includes("paseo plugin reload apm"));
  assert.match(logs.find((l) => /engine acme\/widgets: version drift/.test(l)) ?? "", /skills drift: agy/);

  // Second tick with the same drift is deduplicated.
  await clock.advance(30_000);
  assert.equal(logs.filter((l) => /engine acme\/widgets: version drift/.test(l)).length, 1);

  // Skipped or throwing ticks without health do not falsely clear drift or re-log it on the next tick.
  let mode: "normal" | "skipped" | "throw" = "skipped";
  const host2 = createEngineHost({
    repos: async () => ["acme/widgets"],
    checkoutOf: async () => "/repo",
    tick: async () => {
      if (mode === "throw") throw new Error("boom");
      if (mode === "skipped") return { skipped: "lease", errors: [] };
      return { errors: [], health: { intervalSeconds: 30, cliVersion: "0.7.0", skillsDrift: ["agy: built for 0.7.1, CLI is 0.7.0"] } };
    },
    expectedVersion: () => "0.7.1",
    log: (m) => logs.push(m),
    ...clock,
  });
  const before = logs.length;
  mode = "normal";
  await host2.start();
  await clock.advance(0);
  mode = "skipped";
  await clock.advance(30_000);
  mode = "throw";
  await clock.advance(30_000);
  mode = "normal";
  await clock.advance(30_000);
  const host2Logs = logs.slice(before);
  assert.equal(host2Logs.filter((l) => /version drift \(/.test(l)).length, 1);
  assert.equal(host2Logs.filter((l) => /version drift cleared/.test(l)).length, 0);
  void host2.stop();

  // The tick runs the engine's CLI (the global one), so a version other than the plugin's is no drift by itself.
  // Clearing drift logs once.
  health = { intervalSeconds: 30, cliVersion: "0.6.9" };
  await clock.advance(30_000);
  assert.equal(logs.filter((l) => /version drift cleared/.test(l)).length, 1);

  void host.stop();
});

test("engine host: a config warning is logged once for each change and never becomes the repository's error (#2092)", async () => {
  const clock = fakeClock();
  const logs: string[] = [];
  const warning = "intake.language: renamed to submit.language; its value is used as submit.language; run `apm-flow migrate` to rewrite the file";
  let health: HostTick["health"] = { intervalSeconds: 30, configWarnings: [warning] };
  const host = createEngineHost({ repos: async () => ["acme/widgets"], checkoutOf: async () => "/repo", tick: async () => ({ errors: [], health }), log: (m) => logs.push(m), ...clock });
  await host.start();
  await clock.advance(0);
  await clock.advance(30_000);
  const warned = logs.filter((l) => /engine acme\/widgets: config warning: /.test(l));
  assert.equal(warned.length, 1, "the same warning is logged once");
  assert.ok(warned[0].includes(warning));
  assert.equal(host.status().find((r) => r.repo === "acme/widgets")?.error, null, "a warning sets no error");
  health = { intervalSeconds: 30 };
  await clock.advance(30_000);
  assert.equal(logs.filter((l) => /config warning cleared/.test(l)).length, 1);
  void host.stop();
});

test("engine host: plugin drift is a warning once per on-disk version, at start and mid-run, and the ticks go on (#2093)", async () => {
  const clock = fakeClock();
  const logs: string[] = [];
  let ticks = 0;
  let onDisk = "0.7.0";
  const host = createEngineHost({
    repos: async () => ["acme/widgets"],
    checkoutOf: async () => "/repo",
    tick: async () => { ticks += 1; return { errors: [], health: { intervalSeconds: 30 } }; },
    pluginVersion: "0.7.0",
    expectedVersion: () => onDisk,
    log: (m) => logs.push(m),
    ...clock,
  });
  const drift = () => logs.filter((l) => /^engine host: version drift \(/.test(l));
  await host.start();
  await clock.advance(0);
  assert.equal(drift().length, 0, "no drift while the plugin is the one on disk");
  // The plugin is updated on disk while this one runs: the next tick warns once and goes on.
  onDisk = "0.7.1";
  await clock.advance(30_000);
  await clock.advance(30_000);
  assert.equal(drift().length, 1);
  assert.match(drift()[0], /plugin 0\.7\.0, on disk 0\.7\.1.*paseo plugin reload apm/);
  assert.ok(ticks >= 3, `the engine kept ticking (${ticks})`);
  // Another update on disk is another warning; a reload that matches the disk again clears it.
  onDisk = "0.7.2";
  await clock.advance(30_000);
  assert.equal(drift().length, 2);
  onDisk = "0.7.0";
  await clock.advance(30_000);
  assert.equal(logs.filter((l) => l === "engine host: version drift cleared").length, 1);
  void host.stop();
});

test("engine host: stop() starts no new tick and resolves only after the running tick ends", async () => {
  let release: () => void = () => {};
  const started: string[] = [];
  const { host, clock } = setup({ "acme/a": () => { started.push("a"); return new Promise<HostTick>((res) => { release = () => res(ok(30)); }); } });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(started, ["a"]);
  let stopped = false;
  const done = host.stop().then(() => { stopped = true; });
  await clock.advance(120_000);
  assert.equal(stopped, false, "the running tick has not ended");
  release();
  await done;
  await clock.advance(120_000);
  assert.deepEqual(started, ["a"], "no new tick after stop");
});

test("engine host: stop() gives up on a tick that outlasts its bound", async () => {
  const { host, clock } = setup({ "acme/a": () => new Promise<HostTick>(() => {}) });
  await host.start();
  await clock.advance(0);
  let stopped = false;
  const done = host.stop(5_000).then(() => { stopped = true; });
  await clock.advance(4_000);
  assert.equal(stopped, false);
  await clock.advance(2_000);
  await done;
  assert.equal(stopped, true);
});

test("engine host: stop() with nothing running resolves at once", async () => {
  const { host } = setup({ "acme/a": () => ok() });
  await host.start();
  await host.stop();
});

// runCli: one retry with the bundled copy, only for a failure before the CLI acted (fake exec, no real process).
type Fail = { code?: unknown; killed?: boolean; stdout?: string; stderr?: string; message: string };
function fakeExec(results: Array<Fail | string>) {
  const calls: string[][] = [];
  const exec = async (_bin: string, args: string[]) => {
    calls.push(args);
    const r = results.shift()!;
    if (typeof r === "string") return { stdout: r, stderr: "" };
    throw Object.assign(new Error(r.message), r);
  };
  return { calls, exec };
}
const retryCase = (name: string, args: string[], failure: Fail) =>
  test(`runCli retries once with the bundled copy: ${name}`, async () => {
    const { calls, exec } = fakeExec([failure, "{}"]);
    const logs: string[] = [];
    const r = await runCli("/repo", args, { cli: null, exec, bundled: async () => "/bundled/apm-flow.mjs", log: (l) => logs.push(l), env: {}, locate: async () => "/global/apm-flow.mjs" });
    assert.equal(r.stdout, "{}");
    assert.deepEqual(calls.map((c) => c[0]), ["/global/apm-flow.mjs", "/bundled/apm-flow.mjs"]);
    assert.equal(logs.length, 1);
  });
const tickArgs = ["engine", "tick", "--paseo", "--json"];
const brokerArgs = ["engine", "broker", "--paseo", "--json"];
const modMissing = { message: "x", code: 1, stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/g/apm/x.mjs'\nSyntaxError: x" };
const loadExit = { message: "x", code: 75, stderr: "apm-flow: install in progress (the CLI failed to load: Cannot find module)" };
const guardExit = { message: "x", code: 75, stderr: "apm-flow: install in progress (package folder was replaced)" };
void retryCase("tick, main module failed to load", tickArgs, loadExit);
void retryCase("broker, main module failed to load", brokerArgs, loadExit);
void retryCase("tick, install guard", tickArgs, guardExit);
void retryCase("broker, install guard", brokerArgs, guardExit);

for (const [name, failure] of [
  ["tick printed its JSON and exited 1", { message: "x", code: 1, stdout: '{"errors":[{"step":"s"}]}', stderr: "" }],
  ["timeout", { message: "x", killed: true, stderr: "" }],
  ["generic CLI error", { message: "x", code: 1, stderr: "apm-flow: panel write failed" }],
  ["load-error text in stderr after the CLI may have written", modMissing],
  ["exit 75 without the marker", { message: "x", code: 75, stderr: "boom" }],
] as Array<[string, Fail]>) {
  test(`runCli does not retry: ${name}`, async () => {
    const { calls, exec } = fakeExec([failure, "{}"]);
    await assert.rejects(runCli("/repo", ["engine", "tick"], { exec, bundled: async () => "/bundled/apm-flow.mjs", log: () => {}, env: {}, locate: async () => "/global/apm-flow.mjs" }));
    assert.equal(calls.length, 1);
  });
}

test("runCli does not retry a CLI path it was given, nor when the bundled copy is the one that failed", async () => {
  const a = fakeExec([loadExit]);
  await assert.rejects(runCli("/repo", ["x"], { cli: "/given.mjs", exec: a.exec, bundled: async () => "/b.mjs", log: () => {} }));
  assert.equal(a.calls.length, 1);
  const b = fakeExec([loadExit]);
  await assert.rejects(runCli("/repo", ["x"], { exec: b.exec, bundled: async () => "/b.mjs", log: () => {}, env: {}, locate: async () => "/b.mjs" }));
  assert.equal(b.calls.length, 1);
});

test("runCli gives the first stderr line for a usage error (exit 2) and the last line for other exits", async () => {
  const stderr = "apm-flow engine: unknown flag --note (try: apm-flow help)\nusage:\n  engine ack <key>... [--by <who>]  ack queued signals\n";
  const run = (code: number) => runCli("/repo", ["engine", "permission"], { cli: "/given.mjs", exec: fakeExec([{ code, stderr, message: "failed" }]).exec });
  await assert.rejects(run(2), { message: "apm-flow engine: unknown flag --note (try: apm-flow help)" });
  await assert.rejects(run(1), { message: "  engine ack <key>... [--by <who>]  ack queued signals" });
});

test("runCli does not retry when APM_ENGINE_CLI forces the copy", async () => {
  const { calls, exec } = fakeExec([loadExit, "{}"]);
  await assert.rejects(runCli("/repo", ["engine", "broker"], { exec, bundled: async () => "/b.mjs", log: () => {}, env: { APM_ENGINE_CLI: "/wt/bin/apm-flow.mjs" }, locate: async () => "/wt/bin/apm-flow.mjs" }));
  assert.equal(calls.length, 1);
});

test("engine host: each tick carries its snapshot mode: webhook, no-webhook, or forced for a nudged refresh (#2770)", async () => {
  const clock = fakeClock();
  const seen: string[] = [];
  let live = true;
  const host = createEngineHost({
    repos: async () => ["acme/a"], checkoutOf: async () => "/src/acme/a",
    tick: async (_c, opts) => (seen.push(`${opts?.snapshotMode}:${opts?.snapshotMaxAgeSec ?? 0}`), { errors: [], health: { intervalSeconds: 30, minTickGapSeconds: 0 } }),
    snapshotMaxAgeSec: () => (live ? 600 : 0),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, log: () => {}, nudgeMs: 2_000, syncMs: 600_000, refreshMinMs: 0,
  });
  await host.start();
  await clock.advance(0);
  assert.deepEqual(seen.splice(0), ["forced:0"], "the first tick of a repository reads fresh");
  await clock.advance(30_000);
  assert.deepEqual(seen.splice(0), ["webhook:600"], "verified deliveries: the mode and the age an older CLI uses");
  live = false;
  await clock.advance(30_000);
  assert.deepEqual(seen.splice(0), ["no-webhook:0"], "Needs repair or no delivery: no age");
  host.nudge("acme/a", { refreshGithub: true });
  await clock.advance(2_000);
  assert.deepEqual(seen.splice(0), ["forced:0"], "a nudged refresh");
  void host.stop();
});

test("engine host: runEngineTick sends the mode in APM_SNAPSHOT_MODE and the age as the flag an older CLI reads (#2770)", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { runEngineTick } = await import("../server/engine-host.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-host-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(cli, "console.log(JSON.stringify({ errors: [{ step: 'fill', error: process.argv.slice(2).join(' ') + ' | ' + (process.env.APM_SNAPSHOT_MODE ?? 'none') }] })); process.exit(1);\n");
  const error = async (opts?: Parameters<typeof runEngineTick>[2]) => (await runEngineTick(dir, cli, opts)).errors[0].error;
  assert.equal(await error({ snapshotMaxAgeSec: 600, snapshotMode: "webhook" }), "engine tick --paseo --json --snapshot-max-age 600 | webhook");
  assert.equal(await error({ snapshotMode: "no-webhook" }), "engine tick --paseo --json | no-webhook");
  assert.equal(await error({ snapshotMode: "forced" }), "engine tick --paseo --json | forced");
  assert.equal(await error(), "engine tick --paseo --json | none", "an older host sends no mode");
});
