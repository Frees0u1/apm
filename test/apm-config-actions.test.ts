// APM configuration page: profile choice with edits, single-flight writes, timed Confirm revoke, focus on Change in profile.
import assert from "node:assert/strict";
import test from "node:test";
import { apmHeading, bannerRoles, createConfirm, createFlight, focusRowControl, MONO_LABEL_WIDTH, parseMigrationWarning, profileChoice, REVOKE_CONFIRM_MS, splitDottedKey, type Timers } from "../client/apm-config-actions.ts";
import type { FocusDoc, Focusable } from "../client/focus-opener.ts";
import { t } from "../client/i18n/index.ts";

test("profileChoice: unsaved edits ask first, no edits switch directly", () => {
  assert.equal(profileChoice(2), "ask");
  assert.equal(profileChoice(1), "ask");
  assert.equal(profileChoice(0), "switch");
});

test("createFlight: a second press during a write sends no second write; the id frees after success and failure", async () => {
  const flight = createFlight();
  let calls = 0;
  let release!: () => void;
  const first = flight.run("rm:1", () => { calls++; return new Promise<void>((r) => { release = r; }); });
  assert.equal(flight.busy("rm:1"), true);
  assert.equal(await flight.run("rm:1", async () => { calls++; }), false);
  assert.equal(calls, 1);
  assert.equal(flight.busy("rm:2"), false);
  release();
  assert.equal(await first, true);
  assert.equal(flight.busy("rm:1"), false);
  await assert.rejects(flight.run("rm:1", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(flight.busy("rm:1"), false);
  assert.equal(await flight.run("rm:1", async () => { calls++; }), true);
  assert.equal(calls, 2);
});

test("createFlight: onChange fires when a write starts and when it ends", async () => {
  const flight = createFlight();
  const seen: boolean[] = [];
  await flight.run("a", async () => {}, () => seen.push(flight.busy("a")));
  assert.deepEqual(seen, [true, false]);
});

const fakeTimers = () => {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const timers: Timers = { set: (fn, ms) => { pending.set(next, { fn, ms }); return next++; }, clear: (h) => { pending.delete(h as number); } };
  return { timers, pending };
};

test("createConfirm: first press arms, same row confirms, another row re-arms there", () => {
  const { timers, pending } = fakeTimers();
  const seen: (string | null)[] = [];
  const c = createConfirm(timers, (a) => seen.push(a));
  assert.equal(c.press("g1"), "arm");
  assert.equal(c.armed(), "g1");
  assert.equal(c.press("g2"), "arm");
  assert.equal(c.armed(), "g2");
  assert.equal(pending.size, 1);
  assert.equal(c.press("g2"), "confirm");
  assert.equal(c.armed(), null);
  assert.equal(pending.size, 0);
  assert.deepEqual(seen, ["g1", "g2", null]);
});

test("createConfirm: the armed row falls back after the timeout; dispose clears the timer", () => {
  const { timers, pending } = fakeTimers();
  const c = createConfirm(timers, () => {});
  c.press("g1");
  const [t] = [...pending.values()];
  assert.equal(t!.ms, REVOKE_CONFIRM_MS);
  pending.clear();
  t!.fn();
  assert.equal(c.armed(), null);
  c.press("g1");
  assert.equal(pending.size, 1);
  c.dispose();
  assert.equal(pending.size, 0);
});

test("createConfirm: a null timeout stays armed until clear; a press can override the timeout", () => {
  const { timers, pending } = fakeTimers();
  const seen: (string | null)[] = [];
  const c = createConfirm(timers, (a) => seen.push(a), null);
  assert.equal(c.press("a"), "arm");
  assert.equal(pending.size, 0);
  c.clear();
  assert.equal(c.armed(), null);
  c.clear();
  assert.deepEqual(seen, ["a", null], "clearing an idle confirm notifies nothing");
  assert.equal(c.press("a", 250), "arm");
  assert.equal([...pending.values()][0]!.ms, 250);
});

test("createConfirm: setMs re-times the armed row and later presses; clear and dispose stop the timer", () => {
  const { timers, pending } = fakeTimers();
  const c = createConfirm(timers, () => {}, null);
  c.setMs(5000);
  assert.equal(pending.size, 0, "idle: nothing to time");
  c.press("a");
  assert.equal([...pending.values()][0]!.ms, 5000);
  c.setMs(null);
  assert.equal(pending.size, 0);
  assert.equal(c.armed(), "a", "removing the timeout keeps the row armed");
  c.setMs(1000);
  assert.equal([...pending.values()][0]!.ms, 1000);
  c.clear();
  assert.equal(pending.size, 0);
  c.press("b");
  assert.equal(pending.size, 1);
  c.dispose();
  assert.equal(pending.size, 0);
});

test("focusRowControl: focuses the control named by the row key; nothing without a document or a match", () => {
  let focused = 0;
  const el: Focusable = { focus() { focused++; } };
  const doc: FocusDoc = { activeElement: null, querySelector: (s) => (s === '[aria-label="capacity.claude"]' ? el : null) };
  const increase = (key: string) => t("settings.apm.increase", { key });
  assert.equal(focusRowControl("capacity.claude", doc, (s) => s, increase("capacity.claude")), el);
  assert.equal(focused, 1);
  const stepper: Focusable = { focus() { focused++; } };
  const stepDoc: FocusDoc = { activeElement: null, querySelector: (s) => (s === '[aria-label="Increase dispatch.capacity.planner"]' ? stepper : null) };
  assert.equal(focusRowControl("dispatch.capacity.planner", stepDoc, (s) => s, increase("dispatch.capacity.planner")), stepper);
  assert.equal(focused, 2);
  focused = 1;
  assert.equal(focusRowControl("other", doc, (s) => s, increase("other")), null);
  assert.equal(focusRowControl("capacity.claude", undefined, (s) => s, increase("capacity.claude")), null);
  assert.equal(focused, 1);
});

test("focusRowControl: the stepper is found by the label the caller gives, whatever the language", () => {
  let focused = 0;
  const stepper: Focusable = { focus() { focused++; } };
  const doc: FocusDoc = { activeElement: null, querySelector: (s) => (s === '[aria-label="Erhöhen dispatch.capacity.planner"]' ? stepper : null) };
  assert.equal(focusRowControl("dispatch.capacity.planner", doc, (s) => s, "Erhöhen dispatch.capacity.planner"), stepper);
  assert.equal(focusRowControl("dispatch.capacity.planner", doc, (s) => s, t("settings.apm.increase", { key: "dispatch.capacity.planner" })), null);
  assert.equal(focused, 1);
});

test("splitDottedKey: dotted keys split after each dot, plain keys stay whole", () => {
  assert.deepEqual(splitDottedKey("dispatch.capacity.implementer"), ["dispatch.", "capacity.", "implementer"]);
  assert.deepEqual(splitDottedKey("dispatch.capacity.verifier"), ["dispatch.", "capacity.", "verifier"]);
  assert.deepEqual(splitDottedKey("profile"), ["profile"]);
  assert.equal(splitDottedKey("dispatch.capacity.implementer").join(""), "dispatch.capacity.implementer");
});

test("MONO_LABEL_WIDTH: monospace dotted keys get a wider column than prose rows", () => {
  assert.ok(MONO_LABEL_WIDTH > 200, `mono width ${MONO_LABEL_WIDTH} is wider than 200`);
});

test("apmHeading: compact shows the short title, wide keeps the full title", () => {
  assert.equal(apmHeading(true, "APM configuration", "APM configuration · acme/widgets"), "APM configuration");
  assert.equal(apmHeading(false, "APM configuration", "APM configuration · acme/widgets"), "APM configuration · acme/widgets");
  assert.equal(apmHeading(true, "APM 配置", "APM 配置 · acme/widgets"), "APM 配置");
});

test("parseMigrationWarning: backticks are stripped and the command is taken out", () => {
  const warning = ".github/apm.example.yml: intake.language: renamed to submit.language; its value is used as submit.language; run `apm-flow migrate` to rewrite the file";
  const parsed = parseMigrationWarning(warning);
  assert.equal(parsed.command, "apm-flow migrate");
  assert.ok(!parsed.text.includes("`"), "no literal backtick stays");
  assert.ok(parsed.text.includes("apm-flow migrate"), "the command stays in the text");
});

test("parseMigrationWarning: a warning with no backticked command keeps its text", () => {
  const warning = "dispatch.maxImplementers: renamed to dispatch.capacity.implementer";
  assert.deepEqual(parseMigrationWarning(warning), { text: warning, command: null });
});

test("bannerRoles: a warning banner with children leaves the container role unset and keeps text on the message", () => {
  assert.deepEqual(bannerRoles("warning", true), { container: undefined, messageText: "text" });
});

test("bannerRoles: a warning banner with no children keeps the text role on the container", () => {
  assert.deepEqual(bannerRoles("warning", false), { container: "text", messageText: undefined });
});

test("bannerRoles: a danger banner keeps the alert role on the container with or without children", () => {
  assert.deepEqual(bannerRoles("danger", false), { container: "alert", messageText: undefined });
  assert.deepEqual(bannerRoles("danger", true), { container: "alert", messageText: undefined });
});

test("splitDottedKey: segments hold no zero-width character and join to the exact key", () => {
  for (const key of ["dispatch.capacity.implementer", "dispatch.capacity.verifier", "profile"]) {
    const segs = splitDottedKey(key);
    assert.equal(segs.join(""), key);
    assert.ok(segs.every((s) => !s.includes(String.fromCharCode(0x200b)) && !s.includes(String.fromCharCode(0x200c))), `segment of ${key} holds a hidden character`);
  }
});
