// Follow-ups: the record, its validation, the schedule and the remove event, on the in-memory state (no directory).
import assert from "node:assert/strict";
import test from "node:test";
import { addFollowUp, editFollowUp, formatFollowUp, getFollowUp, listFollowUps, markFollowUpSeen, removeFollowUp, scheduleFollowUp } from "../workflow/lib/engine/follow-ups.mjs";
import { exportAll } from "../workflow/lib/engine/state/common.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";

const NOW = Date.parse("2026-12-26T10:00:00Z");
const input = { title: "Does #12 land?", question: "Did the PR merge?", subject: "12", hints: ["check CI"], until: "2027-01-31" };
const code = (c) => (e) => e.code === c;

test("edit preserves old records and skips writes for equal values", () => {
  const st = memoryState();
  const doc = st.doc("follow-ups");
  const old = {
    ...addFollowUp(st, input, { by: "owner", now: NOW }),
    schedule: { time: "08:00", days: ["daily"] }, scheduleOn: true,
    nextReportAt: "next", seenAt: "seen", lastReportAt: "last",
    lastSkip: { at: "then", reason: "quota" }, reports: [{ summary: "first" }],
  };
  doc.set({ v: 1, seq: 1, followUps: [old] });
  const before = getFollowUp(st, old.id);
  assert.deepEqual(before, { ...old, updatedAt: null, updatedBy: null, ignoredMissing: [] });
  assert.doesNotMatch(formatFollowUp(before), /updated:/);
  let writes = 0;
  const counted = { ...st, doc: () => ({
    update: (fn) => doc.update((current) => {
      const next = fn(current);
      if (next !== undefined) writes++;
      return next;
    }),
  }) };
  const fields = { title: "New", question: "When?", subject: 4, until: null, hints: ["a", "b"] };
  const changed = editFollowUp(counted, old.id, fields, { by: "editor", now: NOW });
  assert.deepEqual(changed, { ...old, ...fields, ignoredMissing: [], updatedBy: "editor", updatedAt: new Date(NOW).toISOString() });
  assert.match(formatFollowUp(changed), /updated: .* by editor/);
  for (const change of [{}, { hints: [" a ", "b"], subject: "4" }]) {
    assert.deepEqual(editFollowUp(counted, old.id, change, { by: "other" }), changed);
  }
  assert.equal(writes, 1);
  assert.deepEqual(listFollowUps(st), [changed]);
  assert.deepEqual(st.events.read(), []);
  assert.deepEqual(editFollowUp(st, old.id, { hints: ["b", "a"] }).hints, ["b", "a"]);
});

test("add stores the epic fields and returns ids in sequence", () => {
  const st = memoryState({ now: () => NOW });
  const a = addFollowUp(st, input, { by: "maintainer", now: NOW });
  const b = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  assert.deepEqual([a.id, b.id], ["fu-1", "fu-2"]);
  assert.deepEqual(getFollowUp(st, "fu-1"), { id: "fu-1", title: "Does #12 land?", question: "Did the PR merge?", subject: 12, hints: ["check CI"], schedule: null, scheduleOn: false, until: "2027-01-31", createdBy: "maintainer", createdAt: "2026-12-26T10:00:00.000Z", lastReportAt: null, nextReportAt: null, lastSkip: null, reports: [], seenAt: null, updatedBy: null, updatedAt: null, ignoredMissing: [] });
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
  assert.equal(f.nextReportAt, null);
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
  assert.deepEqual(subs.sort(), ["add", "edit", "list", "missing", "remove", "report", "schedule", "seen", "show", "try"]);
  assert.deepEqual(lookup("follow-up", "missing").caps, lookup("permissions", "entry").caps);
  for (const sub of ["add", "edit", "schedule", "remove", "report", "try"]) assert.deepEqual(lookup("follow-up", sub).roles, ["supervisor"], sub);
  assert.deepEqual(lookup("follow-up", "edit").caps, lookup("follow-up", "schedule").caps);
  for (const sub of ["list", "show"]) assert.ok(lookup("follow-up", sub).roles.includes("implementer"), sub);
});

test("the CLI: try and add --try are listed in the flags and the help (#2314 AC-4)", async () => {
  const { readFileSync } = await import("node:fs");
  const flags = readFileSync(new URL("../workflow/lib/cli-flags.mjs", import.meta.url), "utf8");
  assert.match(flags, /"follow-up": \{[^\n]*"--try": false/);
  const help = readFileSync(new URL("../workflow/lib/help.mjs", import.meta.url), "utf8");
  assert.match(help, /follow-up try <id>/);
  assert.match(help, /\[--try\]/);
});

test("the library and the CLI handler import no GitHub module", async () => {
  const { readFileSync } = await import("node:fs");
  const lib = readFileSync(new URL("../workflow/lib/engine/follow-ups.mjs", import.meta.url), "utf8");
  assert.deepEqual([...lib.matchAll(/^import .* from "(.*)"/gm)].map((m) => m[1]), ["../../../shared/helpers.mjs", "../../../shared/time-zone.mjs", "../denial-shape.mjs", "./runs.mjs", "./store.mjs", "./state/index.mjs"]);
});

test("the report schema file is the engine's constant, and the validator agrees with it on samples (AC-4)", async () => {
  const { readFileSync } = await import("node:fs");
  const { FOLLOW_UP_SCHEMA, validateFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const file = JSON.parse(readFileSync(new URL("../workflow/spec/follow-up-report.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(file, JSON.parse(JSON.stringify(FOLLOW_UP_SCHEMA)));
  assert.equal(file.additionalProperties, false);
  assert.deepEqual(file.properties.status.enum, ["on-track", "needs-attention", "done", "unknown"]);
  assert.deepEqual(file.required, ["v", "run", "status", "summary", "needsYou", "items", "metrics", "missing", "changes", "action", "details"]);
  assert.equal(file.properties.v.const, 4);
  assert.deepEqual(file.properties.details.anyOf, [{ type: "string", minLength: 1, maxLength: 20000 }, { type: "null" }]);
  assert.deepEqual(file.properties.missing.items.properties.source.enum, ["sandbox", "broker", "other"]);
  assert.equal(file.properties.missing.maxItems, 10);
  const limits = [file.properties.summary.maxLength, file.properties.needsYou.maxItems, file.properties.items.maxItems, file.properties.metrics.maxItems, file.properties.changes.maxItems];
  assert.deepEqual(limits, [100, 5, 12, 5, 5]);
  assert.equal(file.properties.summary.pattern, "^[^\\r\\n]+$", "the schema file refuses a line break in the headline");
  assert.ok(new RegExp(file.properties.summary.pattern).test("one line") && !new RegExp(file.properties.summary.pattern).test("a\nb"));
  const ok = { v: 2, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const ref = { kind: "pr", number: 7 };
  const full = { ...ok, status: "needs-attention", needsYou: [{ ref, reason: "r", action: "a" }, { ref: null, reason: "r", action: "a" }], items: [{ ref: { kind: "issue", number: 2 }, title: "t", stage: "Working", blocker: null, next: "n" }], metrics: [{ label: "Asks", value: "3 up" }], changes: ["c"], action: "x" };
  const n = (k) => "x".repeat(k);
  const atLimit = { ...ok, summary: n(100), needsYou: Array(5).fill({ ref, reason: n(100), action: n(100) }), items: Array(12).fill({ ref, title: n(60), stage: n(24), blocker: n(100), next: n(100) }), metrics: Array(5).fill({ label: n(32), value: n(24) }), changes: Array(5).fill(n(100)), action: n(100) };
  const accepted = [ok, full, atLimit, { ...ok, summary: "😀".repeat(100) }, { ...ok, status: "unknown" }];
  const item = full.items[0];
  const refused = [
    { ...ok, status: "fine" }, { ...ok, summary: "" }, { ...ok, summary: 3 }, { ...ok, summary: n(101) }, { ...ok, summary: "😀".repeat(101) }, { ...ok, summary: "PR 4 merged\nPR 5 waits" }, { ...ok, summary: "a\r\nb" }, { ...ok, summary: "line\n" },
    { ...ok, changes: "a" }, { ...ok, changes: [1] }, { ...ok, changes: Array(6).fill("c") }, { ...ok, changes: [n(101)] }, { ...ok, action: 1 }, { ...ok, action: "" }, { ...ok, action: n(101) },
    { ...ok, needsYou: Array(6).fill(full.needsYou[0]) }, { ...ok, needsYou: [{ ref, reason: n(101), action: "a" }] }, { ...ok, needsYou: [{ ref, reason: "r", action: n(101) }] }, { ...ok, needsYou: [{ reason: "r", action: "a" }] },
    { ...ok, needsYou: [{ ref, reason: "r", action: "a", extra: 1 }] }, { ...ok, needsYou: [{ ref: { kind: "task", number: 1 }, reason: "r", action: "a" }] }, { ...ok, needsYou: [{ ref: { kind: "pr", number: 0 }, reason: "r", action: "a" }] },
    { ...ok, needsYou: [{ ref: { kind: "pr", number: 1.5 }, reason: "r", action: "a" }] }, { ...ok, needsYou: [{ ref: { kind: "pr", number: 1, url: "u" }, reason: "r", action: "a" }] },
    { ...ok, items: Array(13).fill(item) }, { ...ok, items: [{ ...item, ref: null }] }, { ...ok, items: [{ ...item, title: n(61) }] }, { ...ok, items: [{ ...item, stage: n(25) }] }, { ...ok, items: [{ ...item, blocker: n(101) }] },
    { ...ok, items: [{ ...item, blocker: undefined }] }, { ...ok, items: [{ ...item, next: n(101) }] }, { ...ok, items: [{ ...item, extra: 1 }] },
    { ...ok, metrics: Array(6).fill(full.metrics[0]) }, { ...ok, metrics: [{ label: n(33), value: "v" }] }, { ...ok, metrics: [{ label: "l", value: n(25) }] }, { ...ok, metrics: [{ label: "l" }] },
    { ...ok, extra: 1 }, { ...ok, run: "bad run" }, { ...ok, v: 3 }, ...["needsYou", "items", "metrics"].map((k) => Object.fromEntries(Object.entries(ok).filter(([f]) => f !== k))), [], null,
  ];
  for (const s of accepted) assert.deepEqual(validateFollowUpReport(s), [], JSON.stringify(s).slice(0, 80));
  for (const s of refused) assert.ok(validateFollowUpReport(s).length > 0, JSON.stringify(s).slice(0, 120));
  assert.ok(validateFollowUpReport(ok, { run: "r2" }).length > 0, "a report of another run is refused");
});

test("format v3: `missing` items validate; v2 stays valid; limits, source and shape are checked (AC-1, AC-2)", async () => {
  const { validateFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const v2 = { v: 2, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const v3 = { ...v2, v: 3, missing: [] };
  for (const report of [v2, v3]) {
    const item = { ref: { kind: "pr", number: 1 }, title: "Fix", stage: "Merged", blocker: null };
    for (const next of [null, "Check"]) {
      assert.deepEqual(validateFollowUpReport({ ...report, items: [{ ...item, next }] }), []);
    }
    assert.ok(validateFollowUpReport({ ...report, items: [{ ...item, next: "" }] }).length);
  }
  const m = { what: "gh pr list", reason: "network blocked", provider: "codex", source: "sandbox" };
  const n = (k) => "x".repeat(k);
  const accepted = [v2, v3, { ...v3, missing: [m, { ...m, source: "broker" }, { ...m, source: "other" }] }, { ...v3, missing: Array(10).fill({ what: n(100), reason: n(100), provider: n(32), source: "other" }) }];
  const refused = [
    { ...v3, missing: Array(11).fill(m) }, { ...v3, missing: [{ ...m, source: "network" }] }, { ...v3, missing: [{ ...m, what: n(101) }] }, { ...v3, missing: [{ ...m, reason: "" }] },
    { ...v3, missing: [{ ...m, provider: n(33) }] }, { ...v3, missing: [{ ...m, extra: 1 }] }, { ...v3, missing: [{ what: "x", reason: "r", provider: "p" }] }, { ...v3, missing: "none" },
    Object.fromEntries(Object.entries(v3).filter(([k]) => k !== "missing")), { ...v2, missing: [] }, { ...v3, details: null }, { ...v3, v: 5 },
  ];
  for (const s of accepted) assert.deepEqual(validateFollowUpReport(s), [], JSON.stringify(s).slice(0, 80));
  for (const s of refused) assert.ok(validateFollowUpReport(s).length > 0, JSON.stringify(s).slice(0, 120));
  assert.match(validateFollowUpReport({ ...v3, details: null, v: 5 })[0], /v must be 4/);
  assert.match(validateFollowUpReport({ ...v3, missing: [{ ...m, source: "network" }] }).join(), /source must be one of sandbox, broker, other/);
});

test("format v4: `details` is required, null or 1 to 20000 characters; v1, v2 and v3 stay valid (AC-2)", async () => {
  const { validateFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const v2 = { v: 2, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const v3 = { ...v2, v: 3, missing: [] };
  const v4 = { ...v3, v: 4, details: null };
  const accepted = [
    { v: 1, run: "r1", status: "on-track", summary: "s", changes: [], action: null }, v2, v3, v4,
    { ...v4, details: "# List\n\n- a\n- b" }, { ...v4, details: "x".repeat(20000) }, { ...v4, details: "😀".repeat(20000) },
  ];
  const refused = [
    Object.fromEntries(Object.entries(v4).filter(([k]) => k !== "details")), { ...v4, details: "" }, { ...v4, details: "x".repeat(20001) }, { ...v4, details: "😀".repeat(20001) },
    { ...v4, details: 5 }, { ...v4, details: ["a"] }, { ...v3, details: null }, { ...v2, details: null }, { ...v4, v: 5 },
  ];
  for (const s of accepted) assert.deepEqual(validateFollowUpReport(s), [], JSON.stringify(s).slice(0, 80));
  for (const s of refused) assert.ok(validateFollowUpReport(s).length > 0, JSON.stringify(s).slice(0, 120));
  assert.match(validateFollowUpReport({ ...v4, details: "" }).join(), /details must be null or 1 to 20000 characters/);
  assert.deepEqual(validateFollowUpReport(Object.fromEntries(Object.entries(v4).filter(([k]) => k !== "details"))), ["details is required"]);
  assert.match(validateFollowUpReport({ ...v4, v: 5 })[0], /v must be 4/);
});

test("extract: a triple backtick inside a JSON string of `details` does not end the block (review finding 1)", async () => {
  const { extractFollowUpReport, validateFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const base = { v: 4, run: "r1", status: "on-track", summary: "s", needsYou: [], items: [], metrics: [], missing: [], changes: [], action: null };
  const details = "Check:\n\n```bash\ngh pr list\n```\n\nResult: 3 open";
  const fence = (body) => `Text.\n\`\`\`apm-follow-up\n${body}\n\`\`\``;
  const one = extractFollowUpReport(fence(JSON.stringify({ ...base, details })));
  assert.deepEqual(one.errors, []);
  assert.equal(one.report.details, details);
  assert.deepEqual(validateFollowUpReport(one.report), []);
  const pretty = extractFollowUpReport(fence(JSON.stringify({ ...base, details }, null, 2)));
  assert.equal(pretty.report.details, details);
  // Backward compatibility: a closing fence on the line of the JSON, and two blocks (the last one counts), still read.
  assert.equal(extractFollowUpReport(`\`\`\`apm-follow-up\n${JSON.stringify({ ...base, details: null })}\`\`\``).report.v, 4);
  const two = extractFollowUpReport(`${fence(JSON.stringify({ ...base, summary: "first" }))}\n${fence(JSON.stringify({ ...base, details }))}`);
  assert.equal(two.report.details, details);
  assert.match(extractFollowUpReport("no block here").errors[0], /no ```apm-follow-up block/);
});

test("record: a v4 report stores `v: 4` and `details`; only the newest 5 of 7 keep `details`, all 7 stay (AC-3)", async () => {
  const { recordFollowUpReport, DETAILS_KEPT } = await import("../workflow/lib/engine/follow-ups.mjs");
  assert.equal(DETAILS_KEPT, 5);
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  const base = { v: 4, status: "on-track", summary: "h", needsYou: [], items: [], metrics: [], missing: [], changes: ["c"], action: null };
  for (let i = 1; i <= 7; i++) recordFollowUpReport(st, f.id, { ...base, details: `d${i}` }, { run: `r${i}`, now: NOW + i * 1000 });
  const reports = getFollowUp(st, f.id).reports;
  assert.equal(reports.length, 7);
  assert.deepEqual(reports.map((r) => r.details), [undefined, undefined, "d3", "d4", "d5", "d6", "d7"]);
  assert.deepEqual(reports.map((r) => "details" in r), [false, false, true, true, true, true, true]);
  assert.deepEqual(reports.map((r) => r.v), Array(7).fill(4), "an entry that lost `details` keeps every other field");
  assert.deepEqual(reports[0].changes, ["c"]);
  assert.deepEqual(reports[0].missing, []);
  recordFollowUpReport(st, f.id, { ...base, details: null }, { run: "r8", now: NOW + 8000 });
  assert.equal(getFollowUp(st, f.id).reports.at(-1).details, null, "a null `details` is stored as null");
  for (let i = 9; i <= 25; i++) recordFollowUpReport(st, f.id, { ...base, details: `d${i}` }, { run: `r${i}`, now: NOW + i * 1000 });
  const kept = getFollowUp(st, f.id).reports;
  assert.equal(kept.length, 20, "the last 20 reports stay");
  assert.deepEqual(kept.map((r) => "details" in r).filter(Boolean).length, 5);
});

test("record: a v4 report does not rewrite entries of v1, v2 and v3 or an entry with no `v` (AC-5)", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const { followUpReportSchema } = await import("../shared/follow-up-report.ts");
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  const base = { status: "on-track", summary: "h", needsYou: [], items: [], metrics: [], changes: [], action: null };
  recordFollowUpReport(st, f.id, { v: 1, status: "on-track", summary: "old", changes: [], action: null }, { run: "r1", now: NOW });
  recordFollowUpReport(st, f.id, { ...base, v: 2 }, { run: "r2", now: NOW + 1000 });
  recordFollowUpReport(st, f.id, { ...base, v: 3, missing: [] }, { run: "r3", now: NOW + 2000 });
  const before = JSON.parse(JSON.stringify(getFollowUp(st, f.id).reports));
  for (let i = 4; i <= 10; i++) recordFollowUpReport(st, f.id, { ...base, v: 4, missing: [], details: `d${i}` }, { run: `r${i}`, now: NOW + i * 1000 });
  const reports = getFollowUp(st, f.id).reports;
  assert.deepEqual(reports.slice(0, 3), before, "the entries of v1, v2 and v3 are unchanged");
  assert.equal("details" in reports[0] || "details" in reports[1] || "details" in reports[2], false);
  for (const r of reports.slice(0, 3)) assert.equal(followUpReportSchema.parse(r).details, null);
  assert.equal(followUpReportSchema.parse({ at: "2026-12-26T10:00:00.000Z", status: "on-track", summary: "s", v: 4, details: "# x" }).details, "# x");
});

test("record: a v3 report keeps `missing` and `v: 3`; v1 and v2 entries have no `missing`", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  const base = { status: "on-track", summary: "h", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const missing = [{ what: "gh pr list", reason: "network blocked", provider: "codex", source: "sandbox" }];
  recordFollowUpReport(st, f.id, { ...base, v: 2 }, { run: "r1", now: NOW });
  recordFollowUpReport(st, f.id, { ...base, v: 3, missing }, { run: "r2", now: NOW + 1000 });
  const [a, b] = getFollowUp(st, f.id).reports;
  assert.deepEqual([a.v, "missing" in a], [2, false]);
  assert.deepEqual([b.v, b.missing], [3, missing]);
  assert.match(formatFollowUp(getFollowUp(st, f.id)), /missing: gh pr list \(sandbox, codex\): network blocked/);
});

test("`missing:` lines hide a private path or a token in `what` and `reason`, in follow-up show and engine run (review finding 1)", async () => {
  const { formatMissing } = await import("../workflow/lib/denial-shape.mjs");
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  const base = { v: 3, status: "on-track", summary: "h", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const missing = [{ what: "cat /Users/alice/notes.txt", reason: "sandbox refused", provider: "codex", source: "sandbox" }, { what: "git fetch", reason: "no rule", provider: "codex", source: "broker" }];
  recordFollowUpReport(st, f.id, { ...base, missing }, { run: "r1", now: NOW });
  const shown = formatFollowUp(getFollowUp(st, f.id));
  assert.doesNotMatch(shown, /alice|\/Users/);
  assert.match(shown, /missing: \(redacted\) \(sandbox, codex\): sandbox refused/);
  assert.match(shown, /missing: git fetch \(broker, codex\): no rule/);
  assert.deepEqual(formatMissing(missing), shown.split("\n").filter((l) => l.startsWith("  missing:")));
  assert.deepEqual(formatMissing(undefined), []);
});

test("the board schema reads a v3 entry with `missing` and a v2 entry as an empty list (AC-7)", async () => {
  const { followUpReportSchema } = await import("../shared/follow-up-report.ts");
  const base = { at: "2026-12-26T10:00:00.000Z", status: "on-track", summary: "s" };
  const missing = [{ what: "w", reason: "r", provider: "codex", source: "broker" }];
  assert.deepEqual(followUpReportSchema.parse({ ...base, v: 3, missing }).missing, missing);
  assert.deepEqual(followUpReportSchema.parse({ ...base, v: 2 }).missing, []);
  assert.equal(followUpReportSchema.safeParse({ ...base, v: 3, missing: [{ ...missing[0], source: "x" }] }).success, false);
});

test("a report of format v1 stays valid (backward compatibility)", async () => {
  const { validateFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const v1 = { v: 1, run: "r1", status: "on-track", summary: "s", changes: [], action: null };
  const accepted = [v1, { ...v1, status: "done", changes: ["a"], action: "x" }, { ...v1, summary: "s".repeat(300) }, { ...v1, changes: ["c".repeat(300)] }];
  const refused = [{ ...v1, status: "fine" }, { ...v1, summary: "" }, { ...v1, changes: [1] }, { ...v1, action: 1 }, { ...v1, extra: 1 }, { ...v1, needsYou: [] }, { v: 1, run: "r1", status: "done", summary: "s", changes: [] }];
  for (const s of accepted) assert.deepEqual(validateFollowUpReport(s), [], JSON.stringify(s).slice(0, 80));
  for (const s of refused) assert.ok(validateFollowUpReport(s).length > 0, JSON.stringify(s).slice(0, 80));
  assert.ok(validateFollowUpReport(v1, { run: "r2" }).length > 0);
});

test("record: a v2 report keeps its parts; a v1 report and an old entry keep the v1 fields", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  const v2 = { v: 2, status: "needs-attention", summary: "h", needsYou: [{ ref: { kind: "pr", number: 3 }, reason: "r", action: "a" }], items: [{ ref: { kind: "issue", number: 4 }, title: "t", stage: "s", blocker: null, next: "n" }], metrics: [{ label: "l", value: "v" }], changes: ["c"], action: "x" };
  recordFollowUpReport(st, f.id, { v: 1, status: "on-track", summary: "old", changes: [], action: null }, { run: "r1", now: NOW });
  recordFollowUpReport(st, f.id, v2, { run: "r2", now: NOW + 1000 });
  const [a, b] = getFollowUp(st, f.id).reports;
  assert.equal("needsYou" in a, false, "a v1 entry has no v2 parts");
  assert.deepEqual({ ...b, at: undefined }, { at: undefined, run: "r2", ...v2 });
});

test("record: reports append, the last 20 stay, lastReportAt is set, and a removed record drops the report (AC-6)", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { title: "t", question: "q" }, { by: "maintainer", now: NOW });
  for (let i = 1; i <= 21; i++) recordFollowUpReport(st, f.id, { status: "on-track", summary: `s${i}`, changes: [], action: null }, { run: `r${i}`, now: NOW + i * 1000 });
  const rec = getFollowUp(st, f.id);
  assert.equal(rec.reports.length, 20);
  assert.deepEqual([rec.reports[0].summary, rec.reports.at(-1).summary], ["s2", "s21"]);
  assert.equal(rec.lastReportAt, rec.reports.at(-1).at);
  assert.equal(st.events.read({ kind: "follow-up.reported" }).length, 21);
  removeFollowUp(st, f.id, { by: "maintainer", now: NOW });
  assert.equal(recordFollowUpReport(st, f.id, { status: "done", summary: "late", changes: [], action: null }, { run: "r22", now: NOW }), null);
  assert.equal(st.events.read({ kind: "follow-up.report-dropped" }).length, 1);
  assert.equal(listFollowUps(st).length, 0);
});

test("add with a schedule stores it on, checks it like schedule does, and an old record reads seenAt as null (#2146 AC-2)", () => {
  const st = memoryState({ now: () => NOW });
  const f = addFollowUp(st, { ...input, schedule: { time: "22:00", days: "thu,mon" } });
  assert.deepEqual([f.schedule, f.scheduleOn, f.nextReportAt], [{ time: "22:00", days: ["mon", "thu"] }, true, null]);
  assert.deepEqual(addFollowUp(st, { ...input, schedule: { time: "7:05" } }).schedule, { time: "07:05", days: ["daily"] });
  const none = addFollowUp(st, input);
  assert.deepEqual([none.schedule, none.scheduleOn], [null, false]);
  for (const bad of [{ time: "24:00" }, { time: "09:00", days: "funday" }]) assert.throws(() => addFollowUp(st, { ...input, schedule: bad }), code("INVALID_FOLLOW_UP"));
  assert.equal(listFollowUps(st).length, 3, "a refused add stores nothing");
  assert.equal(getFollowUp(st, "fu-1").seenAt, null);
});

test("seen sets seenAt inside the lock, keeps the rest, writes no event and refuses an unknown id (#2146 AC-1)", () => {
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  const before = getFollowUp(st, "fu-1");
  const seen = markFollowUpSeen(st, "fu-1", { now: NOW + 5000 });
  assert.equal(seen.seenAt, "2026-12-26T10:00:05.000Z");
  assert.deepEqual({ ...getFollowUp(st, "fu-1"), seenAt: null }, before);
  assert.equal(st.events.read({}).length, 0);
  assert.throws(() => markFollowUpSeen(st, "fu-9"), code("NO_FOLLOW_UP"));
  assert.match(formatFollowUp(getFollowUp(st, "fu-1")), /seen: 2026-12-26T10:00:05.000Z/);
  assert.doesNotMatch(formatFollowUp(before), /seen:/);
});

test("seen does not lose a report stored before it, and a report after it stays unseen (#2146 AC-1)", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  recordFollowUpReport(st, "fu-1", { status: "done", summary: "s", changes: [], action: null }, { run: "r1", now: NOW });
  markFollowUpSeen(st, "fu-1", { now: NOW + 1000 });
  recordFollowUpReport(st, "fu-1", { status: "done", summary: "s2", changes: [], action: null }, { run: "r2", now: NOW + 2000 });
  const rec = getFollowUp(st, "fu-1");
  assert.equal(rec.reports.length, 2);
  assert.equal(rec.seenAt, "2026-12-26T10:00:01.000Z");
});

test("seen --at marks the report on screen only: a newer report stays unseen and seenAt never moves back (#2253 AC-3)", async () => {
  const { recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const st = memoryState({ now: () => NOW });
  addFollowUp(st, input);
  const report = (n) => recordFollowUpReport(st, "fu-1", { status: "done", summary: `s${n}`, changes: [], action: null }, { run: `r${n}`, now: NOW + n * 1000 });
  report(1);
  // The user opened report 1; report 2 arrived before the board read, with the read at NOW + 9000.
  report(2);
  const at = new Date(NOW + 1000).toISOString();
  assert.equal(markFollowUpSeen(st, "fu-1", { now: NOW + 9000, at }).seenAt, at, "seenAt is the report time, not the current time");
  const rec = getFollowUp(st, "fu-1");
  assert.ok(Date.parse(rec.reports.at(-1).at) > Date.parse(rec.seenAt), "the newer report stays unseen");
  // An older --at never moves seenAt back.
  assert.equal(markFollowUpSeen(st, "fu-1", { now: NOW + 9000, at: new Date(NOW).toISOString() }).seenAt, at);
  // A later --at moves it forward.
  const later = new Date(NOW + 2000).toISOString();
  assert.equal(markFollowUpSeen(st, "fu-1", { now: NOW + 9000, at: later }).seenAt, later);
  // Without --at the current time stands, as before.
  assert.equal(markFollowUpSeen(st, "fu-1", { now: NOW + 9000 }).seenAt, new Date(NOW + 9000).toISOString());
  // An invalid time, and a time later than now, are refused and store nothing.
  assert.throws(() => markFollowUpSeen(st, "fu-1", { at: "not a time" }), code("INVALID_FOLLOW_UP"));
  assert.throws(() => markFollowUpSeen(st, "fu-1", { now: NOW + 9000, at: new Date(NOW + 9001).toISOString() }), code("INVALID_FOLLOW_UP"));
  assert.equal(markFollowUpSeen(st, "fu-1", { now: NOW + 9000, at: new Date(NOW + 9000).toISOString() }).seenAt, new Date(NOW + 9000).toISOString(), "an at equal to now is fine");
  assert.equal(getFollowUp(st, "fu-1").seenAt, new Date(NOW + 9000).toISOString());
});

test("the CLI: seen and add --at/--days (#2146 AC-1, AC-2)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../workflow/lib/cli/local.mjs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function followUp"), src.indexOf("export async function mcp"));
  assert.match(body, /sub === "seen"/);
  assert.match(src, /--days needs --at/);
  const { lookup } = await import("../workflow/lib/manifest.mjs");
  assert.deepEqual(lookup("follow-up", "seen").roles, [], "no worker role marks a report as seen");
  assert.deepEqual(lookup("follow-up", "seen").caps, ["state"]);
});
