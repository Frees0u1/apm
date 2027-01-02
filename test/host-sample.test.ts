// The host load sampler of the booth (server/host-sample.ts) and its parsers (server/host-sample-parse.ts). Every host
// reading, command and timer is injected: no test reads this host, runs a command or starts a real timer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cpuBusy, cpuTimes, meminfoUsed, vmStatUsed } from "../server/host-sample-parse.ts";
import { createHostSampler, HOST_FIRST_MS, HOST_SAMPLE_MS, type HostSampleDeps } from "../server/host-sample.ts";
import type { HostSample } from "../shared/host-sample.ts";

// Recorded `vm_stat` output of a macOS host (Apple silicon, 16 KB pages).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12345.
Pages active:                            400000.
Pages inactive:                          390000.
Pages speculative:                         5000.
Pages throttled:                              0.
Pages wired down:                        150000.
Pages purgeable:                           2000.
"Translation faults":                 123456789.
Pages copy-on-write:                    1234567.
Pages zero filled:                     98765432.
Pages reactivated:                        12345.
Pages purged:                              6789.
File-backed pages:                       300000.
Anonymous pages:                         495000.
Pages stored in compressor:              200000.
Pages occupied by compressor:             60000.
Decompressions:                          111111.
Compressions:                            222222.
Pageins:                                 333333.
Pageouts:                                  4444.
Swapins:                                      0.
Swapouts:                                     0.
`;

// Recorded head of `/proc/meminfo` on a Linux host.
const MEMINFO = `MemTotal:       16318412 kB
MemFree:         1234567 kB
MemAvailable:    9876543 kB
Buffers:          234567 kB
Cached:          7654321 kB
SwapCached:            0 kB
`;

const core = (user: number, sys: number, idle: number) => ({ model: "cpu", speed: 0, times: { user, nice: 0, sys, idle, irq: 0 } });

test("vm_stat: used memory is (active + wired + compressor-occupied pages) × page size", () => {
  const used = vmStatUsed(VM_STAT);
  assert.equal(used, (400000 + 150000 + 60000) * 16384);
  assert.equal(Math.round(((used ?? 0) / 17179869184) * 100), 58);
  assert.equal(vmStatUsed("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 1.\n"), null);
  assert.equal(vmStatUsed(VM_STAT.replace("page size of 16384 bytes", "")), null);
});

test("/proc/meminfo: used memory is MemTotal − MemAvailable, in bytes", () => {
  assert.deepEqual(meminfoUsed(MEMINFO), { used: (16318412 - 9876543) * 1024, total: 16318412 * 1024 });
  assert.equal(meminfoUsed(MEMINFO.replace(/^MemAvailable.*\n/m, "")), null);
  assert.equal(meminfoUsed("MemTotal: 100 kB\nMemAvailable: 200 kB\n"), null);
});

test("CPU busy percent is the difference of two readings; a reset or no elapsed time gives null", () => {
  const before = cpuTimes([core(100, 50, 850), core(100, 50, 850)]);
  const after = cpuTimes([core(160, 70, 1170), core(160, 70, 1170)]);
  assert.deepEqual(before, { busy: 300, total: 2000 });
  assert.ok(before && after);
  assert.equal(cpuBusy(before, after), 20);
  assert.equal(cpuBusy(after, before), null);
  assert.equal(cpuBusy(after, after), null);
  assert.equal(cpuTimes([]), null);
});

type Timer = { fn: () => void; ms: number; done: boolean };

// A fake host: fake timers, counted commands and a CPU that is 20% busy between any two readings.
function fakeHost(over: Partial<HostSampleDeps> = {}) {
  const timers: Timer[] = [];
  let cpuReads = 0;
  const calls = { exec: 0, statfs: 0 };
  const deps: HostSampleDeps = {
    platform: "darwin",
    cpus: () => {
      const n = cpuReads++;
      return [core(100 + 60 * n, 50 + 20 * n, 850 + 320 * n)];
    },
    totalmem: () => 17179869184,
    exec: async () => {
      calls.exec += 1;
      return VM_STAT;
    },
    readFile: async () => MEMINFO,
    statfs: async () => {
      calls.statfs += 1;
      return { bavail: 1000, bsize: 4096 };
    },
    checkRepo: async () => undefined,
    checkoutOf: async (repo) => `/checkouts/${repo}`,
    now: () => Date.parse("2027-01-03T08:00:00Z"),
    setTimer: (fn, ms) => {
      const t = { fn, ms, done: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as Timer).done = true;
    },
    ...over,
  };
  const pending = () => timers.filter((t) => !t.done);
  const flush = async () => {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  };
  // Runs every timer that is due now, then lets the reads settle.
  const fire = async () => {
    for (const t of pending()) {
      t.done = true;
      t.fn();
    }
    await flush();
  };
  return { deps, calls, pending, fire, flush };
}

const samples = (events: unknown[]) => events.filter((e): e is HostSample => typeof e === "object" && e !== null && "memUsed" in e);

test("the first subscriber starts the sampler; the last abort stops it and no command runs after that", async () => {
  const h = fakeHost();
  const sampler = createHostSampler(h.deps);
  const a = new AbortController();
  const b = new AbortController();
  const gotA: unknown[] = [];
  const gotB: unknown[] = [];
  await sampler.watch("o/r", (e) => void gotA.push(e), a.signal);
  assert.equal(h.calls.exec, 0);
  assert.ok(h.pending().some((t) => t.ms === HOST_FIRST_MS));
  await h.fire();
  assert.equal(h.calls.exec, 1);
  assert.deepEqual(samples(gotA), [{ at: "2027-01-03T08:00:00.000Z", cpu: 20, memUsed: (400000 + 150000 + 60000) * 16384, memTotal: 17179869184, diskFree: 4096000 }]);
  assert.ok(h.pending().some((t) => t.ms === HOST_SAMPLE_MS));

  // A second subscriber gets the current sample at once and starts no second sampler.
  await sampler.watch("o/r", (e) => void gotB.push(e), b.signal);
  await h.flush();
  assert.equal(samples(gotB).length, 1);
  assert.equal(h.calls.exec, 1);

  a.abort();
  await h.fire();
  assert.equal(h.calls.exec, 2);
  b.abort();
  assert.deepEqual(h.pending(), []);
  await h.fire();
  assert.equal(h.calls.exec, 2);
  assert.equal(samples(gotA).length, 1);
});

test("an unchanged sample is not pushed again; the heartbeat still comes", async () => {
  const h = fakeHost();
  const sampler = createHostSampler(h.deps);
  const got: unknown[] = [];
  const ac = new AbortController();
  await sampler.watch("o/r", (e) => void got.push(e), ac.signal);
  await h.fire();
  await h.fire();
  assert.equal(samples(got).length, 1);
  assert.ok(got.some((e) => typeof e === "object" && e !== null && "__heartbeat" in e));
  ac.abort();
});

test("a metric the host cannot read is null, and the read fails no subscription", async () => {
  const h = fakeHost({
    cpus: () => {
      throw new Error("no cpus");
    },
    exec: async () => {
      throw new Error("vm_stat: timed out");
    },
    statfs: async () => {
      throw new Error("ENOENT");
    },
  });
  const got: unknown[] = [];
  const ac = new AbortController();
  await createHostSampler(h.deps).watch("o/r", (e) => void got.push(e), ac.signal);
  await h.fire();
  assert.deepEqual(samples(got), [{ at: "2027-01-03T08:00:00.000Z", cpu: null, memUsed: null, memTotal: null, diskFree: null }]);
  ac.abort();
});

test("Linux reads /proc/meminfo; another platform runs no command and shows no memory", async () => {
  const linux = fakeHost({ platform: "linux" });
  const got: unknown[] = [];
  const ac = new AbortController();
  await createHostSampler(linux.deps).watch("o/r", (e) => void got.push(e), ac.signal);
  await linux.fire();
  assert.equal(linux.calls.exec, 0);
  assert.equal(samples(got)[0].memUsed, (16318412 - 9876543) * 1024);
  ac.abort();

  const other = fakeHost({ platform: "win32", checkoutOf: async () => null });
  const gotOther: unknown[] = [];
  const ac2 = new AbortController();
  await createHostSampler(other.deps).watch("o/r", (e) => void gotOther.push(e), ac2.signal);
  await other.fire();
  assert.equal(other.calls.exec, 0);
  assert.equal(other.calls.statfs, 0);
  assert.deepEqual(samples(gotOther), [{ at: "2027-01-03T08:00:00.000Z", cpu: 20, memUsed: null, memTotal: null, diskFree: null }]);
  ac2.abort();
});

test("a read that ends after the last abort is dropped and arms no timer", async () => {
  let release: (out: string) => void = () => undefined;
  const h = fakeHost({ exec: () => new Promise<string>((resolve) => (release = resolve)) });
  const got: unknown[] = [];
  const ac = new AbortController();
  await createHostSampler(h.deps).watch("o/r", (e) => void got.push(e), ac.signal);
  await h.fire();
  ac.abort();
  release(VM_STAT);
  await h.flush();
  assert.deepEqual(samples(got), []);
  assert.deepEqual(h.pending(), []);
});

test("a repository the board does not select is refused before the sampler starts", async () => {
  const h = fakeHost({
    checkRepo: async () => {
      throw new Error("not selected");
    },
  });
  await assert.rejects(createHostSampler(h.deps).watch("o/r", () => undefined, new AbortController().signal), /not selected/);
  assert.deepEqual(h.pending(), []);
});
