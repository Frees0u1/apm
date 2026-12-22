// The notify event catalog: its shape, its spec page, and the single emit path.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT } from "../workflow/lib/config.mjs";
import * as notifyModule from "../workflow/lib/notify.mjs";
import { NOTIFY_EVENTS, notifyEvent } from "../workflow/lib/notify-events.mjs";

const config = { notify: ["notify-test", "{title}", "{message}"] };

test("catalog: seven frozen events with unique ids and valid fields", () => {
  assert.equal(NOTIFY_EVENTS.length, 7);
  assert.ok(Object.isFrozen(NOTIFY_EVENTS));
  assert.equal(new Set(NOTIFY_EVENTS.map((e) => e.id)).size, NOTIFY_EVENTS.length);
  for (const e of NOTIFY_EVENTS) {
    assert.ok(Object.isFrozen(e));
    assert.deepEqual(Object.keys(e).sort(), ["category", "channel", "id", "needsYou", "severity"]);
    assert.match(e.id, /^[a-z]+\.[a-z-]+$/);
    assert.ok(["high", "normal", "info"].includes(e.severity), e.id);
    assert.equal(typeof e.needsYou, "boolean");
    assert.equal(e.channel, "push");
  }
  assert.equal(notifyEvent("nope"), null);
});

test("spec: the table in workflow/spec/notify.md equals the catalog", () => {
  const spec = fs.readFileSync(path.join(KIT_ROOT, "spec", "notify.md"), "utf8");
  const rows = [...spec.matchAll(/^\| `([^`]+)` \| [^|]+ \| (\w+) \| (\w+) \| (true|false) \|$/gm)].map((m) => ({ id: m[1], category: m[2], severity: m[3], needsYou: m[4] === "true" }));
  assert.deepEqual(rows, NOTIFY_EVENTS.map(({ id, category, severity, needsYou }) => ({ id, category, severity, needsYou })));
});

test("emitNotify: unknown id throws, empty config is silent, a failing command does not throw", () => {
  assert.throws(() => notifyModule.emitNotify(config, "nope", { title: "t", message: "m" }), /unknown notify event/);
  const calls = [];
  assert.equal(notifyModule.emitNotify({ notify: [] }, "report.status", { title: "t", message: "m" }, { run: (...a) => calls.push(a) }), false);
  assert.equal(calls.length, 0);
  assert.equal(notifyModule.emitNotify(config, "report.status", { title: "t", message: "m" }, { run: () => { throw new Error("boom"); } }), false);
  const seen = [];
  assert.equal(notifyModule.emitNotify(config, "permission.waiting", { title: "T", message: "M" }, { run: (cmd, args) => seen.push([cmd, ...args]) }), true);
  assert.deepEqual(seen, [["notify-test", "T", "M"]]);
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
  const lib = ["notify.mjs", "engine/asktimeout.mjs", "engine/supervisor.mjs", "engine/supervisor-agent.mjs"].map((f) => fs.readFileSync(path.join(KIT_ROOT, "lib", f), "utf8")).join("\n");
  for (const e of NOTIFY_EVENTS) assert.ok(lib.includes(`"${e.id}"`), `${e.id} has a sender`);
});
