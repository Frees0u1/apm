import assert from "node:assert/strict";
import test from "node:test";
import { classifyForYou } from "../shared/for-you.mjs";
import { forYouSchema, inFlightRowSchema } from "../shared/panel.ts";
import { compactForYou } from "../server/for-you.ts";
import { closesSheet, stampBy, stampColor, stampLabel, stampOf } from "../client/approved-stamp.ts";
import { contrast, parse } from "../client/tint.ts";
import en from "../client/i18n/catalogs/en.ts";

const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const STAMPED = ["approved", "next", "syncing", "merging", "backing-off"];

const entry = (pr: number, stage: string, extra: Record<string, unknown> = {}) =>
  ({ pr, head: H1, approvedHead: H1, stage, why: stage, needsYou: false, ...extra }) as never;
const pr = (n: number, extra: Record<string, unknown> = {}) =>
  ({ pr: n, title: `PR ${n}`, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true, issues: [], ...extra }) as never;

test("AC-2: every approved merge-queue stage carries the approval fact with the approver; a held row needs a head-matched record", () => {
  const result = classifyForYou({
    prs: [pr(1), pr(2), pr(3), pr(4), pr(5)],
    mergeQueue: {
      paused: null,
      holds: [],
      prs: [
        entry(1, "merging", { approvedBy: "alice", approvedVia: "maintainer" }),
        entry(2, "syncing", { approvedBy: "bot", approvedVia: "supervisor" }),
        entry(3, "next", { approvedBy: null }),
        entry(4, "backing-off"),
        entry(5, "held", { approvedBy: "alice", approvedVia: "maintainer" }),
      ],
    },
  });
  assert.doesNotThrow(() => forYouSchema.parse(result));
  const by = new Map(result.inFlight.map((r) => [r.pr, r.approval]));
  assert.deepEqual(by.get(1), { by: "alice", via: "maintainer", head: H1 });
  assert.deepEqual(by.get(2), { by: "bot", via: "supervisor", head: H1 });
  assert.deepEqual(by.get(3), { by: null, via: null, head: H1 });
  assert.deepEqual(by.get(4), { by: null, via: null, head: H1 });
  assert.deepEqual(by.get(5), { by: "alice", via: "maintainer", head: H1 });
});

test("AC-2: a stage the merge queue does not hold carries no fact (ci-failed, conflict, verifying, coding)", () => {
  const result = classifyForYou({
    prs: [
      pr(10, { checks: "fail", issues: [110] }),
      pr(11, { checks: "pending", verdict: "none", approved: false }),
    ],
    runs: [{ role: "implementer", state: "running", ref: { pr: 10, issue: 110 } }],
  });
  assert.ok(result.inFlight.length > 0);
  for (const r of result.inFlight) {
    assert.ok(!STAMPED.includes(r.stage), r.stage);
    assert.equal(r.approval, undefined, `${r.pr} ${r.stage}`);
  }
});

test("AC-3: a stale approval (approved head differs from the head) carries no fact, also in a stamped stage", () => {
  const result = classifyForYou({
    prs: [pr(20, { headSha: H1 }), pr(21, { headSha: H1 })],
    mergeQueue: {
      paused: null,
      holds: [],
      prs: [entry(20, "next", { approvedHead: H2, approvedBy: "alice" }), entry(21, "held", { approvedHead: H2, approvedBy: "alice" })],
    },
  });
  for (const r of result.inFlight) assert.equal(r.approval, undefined, `${r.pr} ${r.stage}`);
});

test("AC-9: a row and a PR item without the fact parse and the compact feed carries it", () => {
  assert.equal(inFlightRowSchema.parse({ pr: 1, title: null, stage: "next", issues: [] }).approval, undefined);
  const result = classifyForYou({
    prs: [pr(30)],
    mergeQueue: { paused: null, holds: [], prs: [entry(30, "next", { approvedBy: "alice", approvedVia: "maintainer" })] },
  });
  const wire = compactForYou({ ...result, followUps: [] } as never) as { inFlight: { pr: number; approval?: unknown }[] };
  assert.deepEqual(wire.inFlight[0].approval, { by: "alice", via: "maintainer", head: H1 });
  assert.deepEqual(inFlightRowSchema.parse({ ...wire.inFlight[0], issues: [] }).approval, { by: "alice", via: "maintainer", head: H1 });
});

test("AC-4: the approver line names the login, the supervisor, or the signed-in login after an optimistic approve", () => {
  const t = ((k: string, v?: Record<string, string>) => String((en.messages as Record<string, unknown>)[k]).replace(/\{(\w+)\}/g, (_, n) => v?.[n] ?? "")) as never;
  const maint = stampOf({ approval: { by: "alice", via: "maintainer" } })!;
  assert.equal(stampBy(maint, t), "by alice");
  assert.equal(stampLabel(maint, t), "Approved by alice");
  const handled = stampOf({ handled: true })!;
  assert.equal(stampBy(handled, t), "by supervisor");
  assert.equal(stampLabel(handled, t), "Approved by supervisor");
  assert.deepEqual(stampOf({ approval: { by: "bot", via: "supervisor" }, me: "alice" }), { by: "bot", via: "supervisor" });
  // Optimistic: a fact with no approver takes the signed-in login only for a maintainer approval, or one of the user's own.
  assert.deepEqual(stampOf({ approval: { by: null, via: "maintainer" }, me: "alice" }), { by: "alice", via: "maintainer" });
  assert.deepEqual(stampOf({ approval: { by: null, via: "supervisor" }, me: "alice" }), { by: null, via: "supervisor" });
  assert.deepEqual(stampOf({ mine: true, me: "alice" }), { by: "alice", via: "maintainer" });
  assert.equal(stampOf({}), null);
  assert.equal(stampOf({ mine: false, me: "alice" }), null);
});

test("AC-5: Approve and the own-PR approve comment keep the review sheet open; only a design Accept closes it", () => {
  assert.equal(closesSheet("approve"), false);
  assert.equal(closesSheet("own"), false);
  assert.equal(closesSheet("revise"), false);
  assert.equal(closesSheet("accept"), true);
});

test("AC-6: card text keeps 4.5:1 over the stamp color in a light and a dark theme", () => {
  const themes = [
    { surface1: "#ffffff", foreground: "#18181b", foregroundMuted: "#71717a", statusSuccess: "#16a34a" },
    { surface1: "#262a28", foreground: "#fafafa", foregroundMuted: "#a1a1aa", statusSuccess: "#22c55e" },
  ];
  for (const c of themes) {
    const color = stampColor(c);
    assert.notEqual(color, c.surface1, "the stamp is visible");
    const bg = parse(color)!;
    assert.ok(contrast(parse(c.foreground)!, bg) >= 4.5, `foreground on ${color}`);
    assert.ok(contrast(parse(c.foregroundMuted)!, bg) >= 4.5, `muted on ${color}`);
  }
  // A token that does not parse draws nothing rather than a wrong color.
  assert.equal(stampColor({ ...themes[0], statusSuccess: "hsl(140 50% 50%)" }), themes[0].surface1);
});

test("AC-2 (reviewer): a head-matched hold record on a ci-failed, conflict or blocked PR gives no fact, and a held row with a match does", () => {
  const holds = [
    entry(40, "waiting", { approvedBy: "alice", approvedVia: "maintainer" }),
    entry(41, "waiting", { approvedBy: "alice", approvedVia: "maintainer" }),
    entry(42, "waiting", { approvedBy: "alice", approvedVia: "maintainer" }),
  ];
  const result = classifyForYou({
    prs: [pr(40, { checks: "fail" }), pr(41, { conflicting: true }), pr(42, { blocked: true })],
    mergeQueue: { paused: null, holds, prs: [] },
  });
  const stages = new Map(result.inFlight.map((r) => [r.pr, r.stage]));
  assert.deepEqual([stages.get(40), stages.get(41), stages.get(42)], ["ci-failed", "conflict", "blocked"]);
  for (const r of result.inFlight) assert.equal(r.approval, undefined, `${r.pr} ${r.stage}`);
});

test("AC-1 (reviewer): a Needs you PR item carries the fact only when the supervisor handled it at a head-matched record; the fact names its head", () => {
  const record = entry(50, "awaiting-approval", { approvedBy: "bot", approvedVia: "supervisor" });
  const run = (status?: { state: string }) => classifyForYou({
    prs: [pr(50, { approved: false })],
    mergeQueue: { paused: null, holds: [record], prs: [] },
    supervisorMode: status ? "autopilot" : null,
    supervisorInbox: (status ? { byKey: { [`pr:50:${H1}`]: { state: status.state, note: null, at: null } }, handled: [] } : null) as never,
  });
  const item = (r: ReturnType<typeof run>) => r.needsYou.items.find((i) => i.kind === "pr" && i.pr === 50) as { approval?: unknown } | undefined;
  assert.equal(item(run())?.approval, undefined, "not autopilot");
  assert.equal(item(run({ state: "pending" }))?.approval, undefined, "pending");
  assert.deepEqual(item(run({ state: "handled" }))?.approval, { by: "bot", via: "supervisor", head: H1 });
});

test("AC-6 (reviewer): the stamp never lowers the muted text by more than 0.25 below the theme's own contrast, and is drawn in the bundled themes", () => {
  const themes = [
    // The bundled light theme: muted text is 4.40:1 on surface1 before any stamp, so 4.5:1 is out of reach.
    { surface1: "#f4f4f5", foreground: "#18181b", foregroundMuted: "#71717a", statusSuccess: "#16a34a" },
    { surface1: "#1f1f23", foreground: "#fafafa", foregroundMuted: "#a1a1aa", statusSuccess: "#34d399" },
  ];
  for (const c of themes) {
    const color = stampColor(c);
    assert.notEqual(color, c.surface1, "the stamp is drawn");
    const base = contrast(parse(c.foregroundMuted)!, parse(c.surface1)!);
    const over = contrast(parse(c.foregroundMuted)!, parse(color)!);
    assert.ok(over >= Math.min(4.5, base - 0.25), `muted ${over.toFixed(2)} over the stamp, ${base.toFixed(2)} without`);
    assert.ok(contrast(parse(c.foreground)!, parse(color)!) >= 4.5);
  }
  // A theme whose foreground is already under 4.5:1 on the surface gets no stamp at all.
  assert.equal(stampColor({ surface1: "#ffffff", foreground: "#8a8a8a", foregroundMuted: "#999999", statusSuccess: "#16a34a" }), "#ffffff");
});
