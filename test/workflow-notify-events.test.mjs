// The notify event catalog: its shape, its spec page, and the single emit path.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT } from "../workflow/lib/config.mjs";
import * as notifyModule from "../workflow/lib/notify.mjs";
import { NOTIFY_EVENTS, notifyEvent } from "../shared/notify-events.mjs";

const config = { notify: ["notify-test", "{title}", "{message}"] };

test("catalog: eleven frozen events with unique ids and valid fields", () => {
  assert.equal(NOTIFY_EVENTS.length, 11);
  assert.ok(Object.isFrozen(NOTIFY_EVENTS));
  assert.equal(new Set(NOTIFY_EVENTS.map((e) => e.id)).size, NOTIFY_EVENTS.length);
  for (const e of NOTIFY_EVENTS) {
    assert.ok(Object.isFrozen(e));
    assert.deepEqual(Object.keys(e).sort(), ["category", "channel", "id", "needsYou", "severity", "template"]);
    assert.equal(typeof e.template, "function", e.id);
    assert.match(e.id, /^[a-z]+\.[a-z-]+$/);
    assert.ok(["high", "normal", "info"].includes(e.severity), e.id);
    assert.equal(typeof e.needsYou, "boolean");
    assert.equal(e.channel, "push");
  }
  assert.equal(notifyEvent("nope"), null);
});

test("templates: each event renders a title and a message, and shows the ref when given", () => {
  const vars = { summary: "S", subject: "git push", needed: "Reply A", msg: "stuck item", what: "PR review", why: "waits", run: "run1", role: "implementer", waitMin: 5, repo: "o/r", minutes: 30, reason: "CPU 95% busy (limit 85%)" };
  for (const e of NOTIFY_EVENTS) {
    const bare = e.template({ ...vars, ref: null });
    assert.ok(bare.title && bare.message, e.id);
    if (e.category === "report" || e.id === "engine.stalled" || e.id === "engine.host-overloaded" || e.id === "supervisor.reauth-needed") continue;
    const pr = e.template({ ...vars, ref: { kind: "pr", number: 12 } });
    assert.match(`${pr.title} ${pr.message}`, /PR #12/, e.id);
    const issue = e.template({ ...vars, ref: { kind: "issue", number: 9 } });
    assert.match(`${issue.title} ${issue.message}`, /#9/, e.id);
    assert.doesNotMatch(`${issue.title} ${issue.message}`, /PR #9/, e.id);
  }
  // The strings the callers built before the templates existed.
  const t = (id, v) => notifyEvent(id).template({ ...vars, ...v });
  assert.deepEqual(t("permission.waiting", { ref: { kind: "pr", number: 3 } }), { title: "o/r: PR #3 implementer is waiting", message: "PR #3 implementer has waited 5m for permission to run: git push" });
  assert.deepEqual(t("supervisor.escalate", { ref: null }), { title: "o/r: supervisor could not finish PR review", message: "stuck item waits; check Paseo." });
  assert.deepEqual(t("report.needs-you", {}), { title: "APM needs you", message: "S" });
  // The board notices, as server/notices.ts worded them before the catalog.
  assert.deepEqual(t("pr.ready", { ref: { kind: "pr", number: 4 } }), { title: "Ready for approval", message: "PR #4 git push" });
  assert.deepEqual(t("pr.merged", { ref: { kind: "pr", number: 4 } }), { title: "Merged", message: "PR #4 git push" });
  assert.deepEqual(t("issue.blocked", { ref: { kind: "issue", number: 5 } }), { title: "Blocked", message: "#5 Reply A" });
  assert.deepEqual(t("issue.blocked", { ref: { kind: "issue", number: 5 }, needed: undefined }), { title: "Blocked", message: "#5 git push" });
  // A stall push while a decision waits keeps the "needs you" title, as report() gave it before the templates.
  assert.deepEqual(t("engine.stalled", { needs: true }), { title: "APM needs you", message: "S" });
  assert.deepEqual(t("engine.stalled", { needs: false }), { title: "APM status", message: "S" });
});

test("spec: the table in workflow/spec/notify.md equals the catalog", () => {
  const spec = fs.readFileSync(path.join(KIT_ROOT, "spec", "notify.md"), "utf8");
  const rows = [...spec.matchAll(/^\| `([^`]+)` \| [^|]+ \| (\w+) \| (\w+) \| (true|false) \|$/gm)].map((m) => ({ id: m[1], category: m[2], severity: m[3], needsYou: m[4] === "true" }));
  assert.deepEqual(rows, NOTIFY_EVENTS.map(({ id, category, severity, needsYou }) => ({ id, category, severity, needsYou })));
});

test("emitNotify: unknown id throws, empty config is silent, a failing command does not throw", () => {
  assert.throws(() => notifyModule.emitNotify(config, "nope", {}), /unknown notify event/);
  const calls = [];
  assert.equal(notifyModule.emitNotify({ notify: [] }, "report.status", { summary: "m" }, { run: (...a) => calls.push(a) }), false);
  assert.equal(calls.length, 0);
  assert.equal(notifyModule.emitNotify(config, "report.status", { summary: "m" }, { run: () => { throw new Error("boom"); } }), false);
  const seen = [];
  assert.equal(notifyModule.emitNotify(config, "permission.waiting", { run: "r1", role: "implementer", waitMin: 5, subject: "git push" }, { repo: "o/r", run: (cmd, args) => seen.push([cmd, ...args]) }), true);
  assert.deepEqual(seen, [["notify-test", "o/r: r1 implementer is waiting", "r1 implementer has waited 5m for permission to run: git push"]]);
});

test("single path: sendNotify is not exported and no file outside notify.mjs calls it", () => {
  assert.equal(notifyModule.sendNotify, undefined);
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.mjs$/.test(ent.name) && p !== path.join(KIT_ROOT, "lib", "notify.mjs") && /sendNotify\(/.test(fs.readFileSync(p, "utf8"))) hits.push(p);
    }
  };
  walk(KIT_ROOT);
  assert.deepEqual(hits, []);
  // Every catalog event has a sender: its id is named in a module other than the catalog.
  const lib = ["notify.mjs", "engine/asktimeout.mjs", "engine/supervisor.mjs", "engine/supervisor-agent.mjs", "engine/host-load.mjs"].map((f) => fs.readFileSync(path.join(KIT_ROOT, "lib", f), "utf8")).join("\n");
  // The board events are sent by server/notices.ts, through `notify emit`.
  const board = fs.readFileSync(path.join(KIT_ROOT, "..", "server", "notices.ts"), "utf8");
  for (const e of NOTIFY_EVENTS) assert.ok((e.category === "board" ? board : lib).includes(`"${e.id}"`), `${e.id} has a sender`);
});
