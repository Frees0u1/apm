import assert from "node:assert/strict";
import { test } from "node:test";
import { hostItems } from "../client/host-line.ts";
import { t } from "../client/i18n/index.ts";
import type { HostSample } from "../shared/contracts.ts";

const full: HostSample = { at: "2027-01-02T10:00:00.000Z", cpu: 42.4, memUsed: 11.4e9, memTotal: 16e9, diskFree: 120e9 };
const shown = (s: HostSample | null) => hostItems(s, t).map((i) => `${i.icon} ${i.value}`).join(" · ");

test("the booth's gauges are an icon and a number for CPU, memory and free disk; the words are the screen reader label", () => {
  assert.equal(shown(full), "Cpu 42% · MemoryStick 71% · HardDrive 120 GB");
  assert.deepEqual(hostItems(full, t).map((i) => i.label), ["CPU 42%", "Memory 71%", "Disk free 120 GB"]);
});

test("no sample, or a sample with no readable metric, shows no gauge", () => {
  assert.deepEqual(hostItems(null, t), []);
  assert.deepEqual(hostItems({ ...full, cpu: null, memUsed: null, memTotal: null, diskFree: null }, t), []);
});

test("a metric the host cannot read has no gauge; memory needs its used and total figures", () => {
  assert.equal(shown({ ...full, diskFree: null, memTotal: null }), "Cpu 42%");
  assert.equal(shown({ ...full, memTotal: 0 }), "Cpu 42% · HardDrive 120 GB");
});

test("sizes and percents round to a short figure", () => {
  const value = (s: Partial<HostSample>, key: string) => hostItems({ ...full, ...s }, t).find((i) => i.key === key)?.value;
  assert.equal(value({ diskFree: 512e6 }, "disk"), "512 MB");
  assert.equal(value({ diskFree: 45.67e9 }, "disk"), "45.7 GB");
  // The figure rounds before it picks its form: no "100.0".
  assert.equal(value({ diskFree: 99.96e9 }, "disk"), "100 GB");
  assert.equal(value({ cpu: 100.4 }, "cpu"), "100%");
  assert.equal(value({ memUsed: 17e9 }, "mem"), "100%");
});
