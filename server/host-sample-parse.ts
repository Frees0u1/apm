// Pure parsers of the host load sample (server/host-sample.ts): CPU busy percent from two `os.cpus()` readings, macOS
// memory from `vm_stat`, Linux memory from `/proc/meminfo`. Each returns null for input it cannot read.

type CpuInfo = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };
// The summed CPU times of all cores: the busy part and the total, in ms since boot.
export type CpuTimes = { busy: number; total: number };

export function cpuTimes(cpus: readonly CpuInfo[]): CpuTimes | null {
  if (cpus.length === 0) return null;
  let busy = 0;
  let total = 0;
  for (const { times: t } of cpus) {
    const all = t.user + t.nice + t.sys + t.idle + t.irq;
    total += all;
    busy += all - t.idle;
  }
  return { busy, total };
}

// The busy percent between two readings. Null when no time passed or a counter went back (a reset).
export function cpuBusy(before: CpuTimes, after: CpuTimes): number | null {
  const total = after.total - before.total;
  const busy = after.busy - before.busy;
  if (total <= 0 || busy < 0) return null;
  return Math.min(100, (busy / total) * 100);
}

// "<label>: <number>" lines as a map; other lines are skipped.
function numberLines(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /^([^:]+):\s+(\d+)/.exec(line);
    if (m) out.set(m[1].trim(), Number(m[2]));
  }
  return out;
}

// Used memory in bytes from `vm_stat`: (active + wired + compressor-occupied pages) × page size. This is close to the
// "Memory Used" of Activity Monitor; `os.freemem()` counts cached files as used and reads too high.
export function vmStatUsed(text: string): number | null {
  const size = /page size of (\d+) bytes/.exec(text);
  const pages = numberLines(text);
  const active = pages.get("Pages active");
  const wired = pages.get("Pages wired down");
  const compressed = pages.get("Pages occupied by compressor");
  if (!size || active === undefined || wired === undefined || compressed === undefined) return null;
  return (active + wired + compressed) * Number(size[1]);
}

// Used and total memory in bytes from `/proc/meminfo`: MemTotal − MemAvailable.
export function meminfoUsed(text: string): { used: number; total: number } | null {
  const kb = numberLines(text);
  const total = kb.get("MemTotal");
  const available = kb.get("MemAvailable");
  if (total === undefined || available === undefined || available > total) return null;
  return { used: (total - available) * 1024, total: total * 1024 };
}
