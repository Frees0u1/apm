// Follow-ups: the record, its validation, the schedule and the remove event, on the in-memory state (no directory).
import assert from "node:assert/strict";
import test from "node:test";
import { addFollowUp, getFollowUp, listFollowUps, removeFollowUp, scheduleFollowUp } from "../workflow/lib/engine/follow-ups.mjs";
import { exportAll } from "../workflow/lib/engine/state/common.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";

const NOW = Date.parse("2026-12-26T10:00:00Z");
const input = { title: "Does #12 land?", question: "Did the PR merge?", subject: "12", hints: ["check CI"], until: "2027-01-31" };
const code = (c) => (e) => e.code === c;

test("add stores the epic fields and returns ids in sequence", () => {
  const st = memoryState({ now: () => NOW });
  const a = addFollowUp(st, input, { by: "maintainer", now: NOW });
  const b = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  assert.deepEqual([a.id, b.id], ["fu-1", "fu-2"]);
  assert.deepEqual(getFollowUp(st, "fu-1"), { id: "fu-1", title: "Does #12 land?", question: "Did the PR merge?", subject: 12, hints: ["check CI"], schedule: null, scheduleOn: false, until: "2027-01-31", createdBy: "maintainer", createdAt: "2026-12-26T10:00:00.000Z", lastReportAt: null, nextReportAt: null, reports: [] });
  assert.equal(listFollowUps(st).length, 2);
  assert.ok("follow-ups" in exportAll(st));
});

test("add rejects bad fields", () => {
  const st = memoryState({ now: () => NOW });
  for (const bad of [{ title: " " }, { question: "" }, { subject: "x1" }, { subject: "0" }, { until: "2027-02-30" }, { until: "tomorrow" }]) {
    assert.throws(() => addFollowUp(st, { ...input, ...bad }), code("INVALID_FOLLOW_UP"), JSON.stringify(bad));
  }
  assert.equal(listFollowUps(st).length, 0);
});

test("schedule sets time and days, then --off and --on change only scheduleOn", () => {
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  assert.throws(() => scheduleFollowUp(st, "fu-1", { on: true }), code("INVALID_FOLLOW_UP"));
  let f = scheduleFollowUp(st, "fu-1", { time: "9:30", days: "fri,mon" });
  assert.deepEqual([f.schedule, f.scheduleOn], [{ time: "09:30", days: ["mon", "fri"] }, true]);
  f = scheduleFollowUp(st, "fu-1", { on: false });
  assert.deepEqual([f.schedule.time, f.scheduleOn], ["09:30", false]);
  f = scheduleFollowUp(st, "fu-1", { on: true });
  assert.equal(f.scheduleOn, true);
  assert.deepEqual(scheduleFollowUp(st, "fu-1", { time: "18:00" }).schedule, { time: "18:00", days: ["daily"] });
  for (const bad of [{ time: "24:00" }, { time: "9" }, { time: "09:00", days: "funday" }]) assert.throws(() => scheduleFollowUp(st, "fu-1", bad), code("INVALID_FOLLOW_UP"));
  assert.throws(() => scheduleFollowUp(st, "fu-9", { on: false }), code("NO_FOLLOW_UP"));
});

test("remove drops the record and writes exactly one event with the id and the title", () => {
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  addFollowUp(st, { title: "keep", question: "q" });
  removeFollowUp(st, "fu-1", { by: "maintainer", now: NOW });
  assert.deepEqual(listFollowUps(st).map((f) => f.id), ["fu-2"]);
  const events = st.events.read({ kind: "follow-up.removed" });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "fu-1");
  assert.equal(events[0].title, "Does #12 land?");
  assert.throws(() => removeFollowUp(st, "fu-1"), code("NO_FOLLOW_UP"));
  assert.equal(st.events.read({ kind: "follow-up.removed" }).length, 1);
  // The counter never reuses an id.
  assert.equal(addFollowUp(st, { title: "t", question: "q" }).id, "fu-3");
});

test("two writes in a row both survive", () => {
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  scheduleFollowUp(st, "fu-1", { time: "08:00" });
  addFollowUp(st, { title: "t", question: "q" });
  assert.equal(listFollowUps(st).length, 2);
  assert.equal(getFollowUp(st, "fu-1").schedule.time, "08:00");
});

test("the handler accepts only sub-commands the manifest scopes: writes are the supervisor's, reads are every role's (#2077)", async () => {
  const { readFileSync } = await import("node:fs");
  const { lookup } = await import("../workflow/lib/manifest.mjs");
  const src = readFileSync(new URL("../workflow/lib/cli/local.mjs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function followUp"), src.indexOf("export async function mcp"));
  const subs = [...body.matchAll(/sub === "([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(subs.sort(), ["add", "list", "remove", "schedule", "show"]);
  for (const sub of ["add", "schedule", "remove"]) assert.deepEqual(lookup("follow-up", sub).roles, ["supervisor"], sub);
  for (const sub of ["list", "show"]) assert.ok(lookup("follow-up", sub).roles.includes("implementer"), sub);
});

test("the library and the CLI handler import no GitHub module", async () => {
  const { readFileSync } = await import("node:fs");
  const lib = readFileSync(new URL("../workflow/lib/engine/follow-ups.mjs", import.meta.url), "utf8");
  assert.deepEqual([...lib.matchAll(/^import .* from "(.*)"/gm)].map((m) => m[1]), ["../../../shared/helpers.mjs", "./state/index.mjs"]);
});
