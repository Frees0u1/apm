import assert from "node:assert/strict";
import { test } from "node:test";
import { hostItems } from "../client/host-line.ts";
import { t } from "../client/i18n/index.ts";
import type { HostSample } from "../shared/contracts.ts";

const full: HostSample = { at: "2027-01-02T10:00:00.000Z", cpu: 42.4, memUsed: 11.4e9, memTotal: 16e9, diskFree: 120e9, netIn: 3.1e6, netOut: 0.4e6, ioRead: 1.2e6, ioWrite: 0.3e6, ioTotal: null };
const line = (s: HostSample | null) => hostItems(s, t).map((i) => `${i.label} ${i.value}`).join(" · ");

test("the booth's host line shows every metric the host can read", () => {
  assert.equal(line(full), "CPU 42% · MEM 71% · DISK 120 GB free · NET ↓3.1 ↑0.4 MB/s · IO r1.2 w0.3 MB/s");
});

test("no sample, or a sample with no readable metric, shows no host line", () => {
  assert.deepEqual(hostItems(null, t), []);
  const none = { ...full, cpu: null, memUsed: null, memTotal: null, diskFree: null, netIn: null, netOut: null, ioRead: null, ioWrite: null };
  assert.deepEqual(hostItems(none, t), []);
});

test("a metric the host cannot read has no pair; a pair needs both of its halves", () => {
  assert.equal(line({ ...full, diskFree: null, netOut: null, memTotal: null }), "CPU 42% · IO r1.2 w0.3 MB/s");
  assert.equal(line({ ...full, memTotal: 0 }), "CPU 42% · DISK 120 GB free · NET ↓3.1 ↑0.4 MB/s · IO r1.2 w0.3 MB/s");
});

test("a host with one combined disk rate (macOS iostat) shows that rate", () => {
  assert.equal(hostItems({ ...full, ioRead: null, ioWrite: null, ioTotal: 1.5e6 }, t).at(-1)?.value, "1.5 MB/s");
  // Separate read and write figures win over a combined one.
  assert.equal(hostItems({ ...full, ioTotal: 9e6 }, t).at(-1)?.value, "r1.2 w0.3 MB/s");
});

test("sizes and rates round to a short figure", () => {
  const value = (s: Partial<HostSample>, key: string) => hostItems({ ...full, ...s }, t).find((i) => i.key === key)?.value;
  assert.equal(value({ diskFree: 512e6 }, "disk"), "512 MB free");
  assert.equal(value({ diskFree: 45.67e9 }, "disk"), "45.7 GB free");
  assert.equal(value({ netIn: 12.6e6, netOut: 0 }, "net"), "↓13 ↑0.0 MB/s");
  // The figure rounds before it picks its form: no "10.0" or "100.0".
  assert.equal(value({ netIn: 9.96e6, netOut: 9.94e6 }, "net"), "↓10 ↑9.9 MB/s");
  assert.equal(value({ diskFree: 99.96e9 }, "disk"), "100 GB free");
  assert.equal(value({ cpu: 100.4 }, "cpu"), "100%");
  assert.equal(value({ memUsed: 17e9 }, "mem"), "100%");
});
