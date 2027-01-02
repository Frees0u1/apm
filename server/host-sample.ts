// The host load of the booth in Agents › Full flow (`apm.host.sample`, docs/board.md "Host load"). One sampler per plugin
// server process. It reads only while at least one subscriber is open: the first subscriber starts it, the last abort
// stops it and drops every reading. It keeps the readings in memory only and calls no engine code; the engine's own
// host-load guard (workflow/lib/engine/host-load.mjs) is separate. A metric it cannot read is null, never an error.
import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";
import type { HeartbeatEvent } from "../shared/heartbeat.ts";
import type { HostSample } from "../shared/host-sample.ts";
import { ignore } from "../shared/ignore.mjs";
import { heartbeat } from "./apm.ts";
import { cpuBusy, cpuTimes, meminfoUsed, vmStatUsed, type CpuTimes } from "./host-sample-parse.ts";

// A sample every HOST_SAMPLE_MS. The first read comes HOST_FIRST_MS after the first subscriber, so that CPU busy % has
// two readings to compare.
export const HOST_SAMPLE_MS = 15_000;
export const HOST_FIRST_MS = 1_000;
const EXEC_TIMEOUT_MS = 5_000;

export type HostSampleDeps = {
  platform: NodeJS.Platform;
  cpus(): ReturnType<typeof os.cpus>;
  totalmem(): number;
  // stdout of the command; rejects on an error or after a timeout.
  exec(file: string, args: string[]): Promise<string>;
  readFile(path: string): Promise<string>;
  statfs(path: string): Promise<{ bavail: number; bsize: number }>;
  // Throws unless the repository is selected in board settings.
  checkRepo(repo: string): Promise<unknown>;
  checkoutOf(repo: string): Promise<string | null>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
};

// The readings of this host: async commands with a timeout, so a hung command never blocks the server.
export function systemHost(): Pick<HostSampleDeps, "platform" | "cpus" | "totalmem" | "exec" | "readFile" | "statfs"> {
  const run = promisify(execFile);
  return {
    platform: process.platform,
    cpus: () => os.cpus(),
    totalmem: () => os.totalmem(),
    exec: async (file, args) => (await run(file, args, { timeout: EXEC_TIMEOUT_MS })).stdout,
    readFile: (p) => readFile(p, "utf8"),
    statfs: (p) => statfs(p),
  };
}

type Push = (event: HostSample | HeartbeatEvent) => Promise<void> | void;
// `last` is the metrics of the last push: an unchanged sample is not pushed again.
type Subscriber = { repo: string; push: Push; last: string };
type Memory = Pick<HostSample, "memUsed" | "memTotal">;
const NO_MEMORY: Memory = { memUsed: null, memTotal: null };

export function createHostSampler(deps: HostSampleDeps) {
  const subs = new Set<Subscriber>();
  // Bumped at every start and stop: a read that ends after a stop is dropped and arms no timer.
  let generation = 0;
  let timer: unknown = null;
  let cpuBefore: CpuTimes | null = null;
  let host: Pick<HostSample, "cpu" | "memUsed" | "memTotal"> | null = null;
  const disks = new Map<string, number | null>();

  function cpu(): number | null {
    let now: CpuTimes | null = null;
    try {
      now = cpuTimes(deps.cpus());
    } catch (e) {
      ignore("host sample: CPU times unreadable; CPU stays empty", e);
    }
    const busy = cpuBefore && now ? cpuBusy(cpuBefore, now) : null;
    cpuBefore = now;
    return busy;
  }

  async function memory(): Promise<Memory> {
    try {
      if (deps.platform === "darwin") {
        const used = vmStatUsed(await deps.exec("vm_stat", []));
        return used === null ? NO_MEMORY : { memUsed: used, memTotal: deps.totalmem() };
      }
      if (deps.platform === "linux") {
        const m = meminfoUsed(await deps.readFile("/proc/meminfo"));
        return m ? { memUsed: m.used, memTotal: m.total } : NO_MEMORY;
      }
    } catch (e) {
      ignore("host sample: memory unreadable; memory stays empty", e);
    }
    return NO_MEMORY;
  }

  // Free space of the volume that holds the repository's checkout.
  async function diskFree(repo: string): Promise<number | null> {
    try {
      const checkout = await deps.checkoutOf(repo);
      if (!checkout) return null;
      const s = await deps.statfs(checkout);
      return s.bavail * s.bsize;
    } catch (e) {
      ignore("host sample: free disk unreadable; disk stays empty", e);
      return null;
    }
  }

  function send(sub: Subscriber) {
    if (!host) return;
    const sample: HostSample = { at: new Date(deps.now()).toISOString(), ...host, diskFree: disks.get(sub.repo) ?? null };
    const key = JSON.stringify([sample.cpu, sample.memUsed, sample.memTotal, sample.diskFree]);
    if (key === sub.last) return;
    sub.last = key;
    void Promise.resolve(sub.push(sample)).catch((e) => ignore("the subscriber is gone; its abort removes it", e));
  }

  async function read(gen: number) {
    const busy = cpu();
    const repos = [...new Set([...subs].map((s) => s.repo))];
    const [mem, free] = await Promise.all([memory(), Promise.all(repos.map(diskFree))]);
    if (gen !== generation) return;
    host = { cpu: busy, ...mem };
    repos.forEach((r, i) => disks.set(r, free[i]));
    for (const sub of subs) send(sub);
  }

  // The next read starts only after the last one ended: one read at a time.
  function arm(gen: number, ms: number) {
    timer = deps.setTimer(() => {
      timer = null;
      void read(gen)
        .catch((e) => ignore("host sample: read failed; the next tick tries again", e))
        .finally(() => {
          if (gen === generation) arm(gen, HOST_SAMPLE_MS);
        });
    }, ms);
  }

  function start() {
    generation += 1;
    cpu();
    arm(generation, HOST_FIRST_MS);
  }

  function stop() {
    generation += 1;
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    cpuBefore = null;
    host = null;
    disks.clear();
  }

  async function watch(repo: string, push: Push, signal: AbortSignal) {
    await deps.checkRepo(repo);
    if (signal.aborted) return;
    const sub: Subscriber = { repo, push, last: "" };
    subs.add(sub);
    signal.addEventListener("abort", () => {
      subs.delete(sub);
      if (subs.size === 0) stop();
    }, { once: true });
    if (subs.size === 1) start();
    else if (host) {
      // A later subscriber gets the current sample at once, with the free disk of its own repository.
      const gen = generation;
      void diskFree(repo).then((free) => {
        if (gen !== generation || !subs.has(sub)) return;
        disks.set(repo, free);
        send(sub);
      });
    }
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  return { watch };
}
