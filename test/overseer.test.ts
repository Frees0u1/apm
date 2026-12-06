import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ago, deriveOverseer, dispatchedOf, quotaText, readOverseers, type StateFiles, STALE_MS, stateDirName, stateRoot } from "../server/overseer.ts";

const NOW = Date.parse("2026-12-04T18:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const files = (f: Partial<StateFiles> = {}): StateFiles => ({ overseer: null, engine: null, usage: null, runs: [], ...f });
const lock = (msAgo: number) => JSON.stringify({ id: "abc", host: "mini", since: at(msAgo + 60_000), seen: at(msAgo) });
const engine = (msAgo: number, intervalSeconds = 30) => JSON.stringify({ lastTick: at(msAgo), intervalSeconds });
const derive = (f: Partial<StateFiles>) => deriveOverseer("acme/widgets", "/s/acme-widgets", files(f), NOW);

test("overseer state: running while the engine ticks, with the session when one is online; off otherwise", () => {
  assert.deepEqual([derive({}).state, derive({}).detail], ["off", null]);
  assert.deepEqual([derive({ engine: engine(10_000) }).state, derive({ engine: engine(10_000) }).detail], ["running", null]);
  const both = derive({ engine: engine(10_000), overseer: lock(5 * 60_000) });
  assert.deepEqual([both.state, both.detail, both.host, both.engineAt], ["running", "overseer online", "mini", at(10_000)]);
  // Three intervals without a tick: the engine stopped, whatever the overseer session does.
  assert.deepEqual([derive({ engine: engine(91_000), overseer: lock(60_000) }).state, derive({ engine: engine(9 * 3600_000) }).detail], ["off", "ticked 9h ago"]);
  assert.equal(derive({ engine: engine(200_000, 120) }).state, "running");
  // A stale claim is no session; a tick far in the future (a skewed clock) is not fresh forever.
  assert.equal(derive({ engine: engine(10_000), overseer: lock(STALE_MS + 1) }).host, null);
  assert.equal(derive({ engine: engine(-3600_000) }).state, "off");
  // Unreadable JSON is treated as absent, never as a crash.
  assert.equal(derive({ overseer: "{not json", engine: "[]" }).state, "off");
});

test("overseer state: no state directory on this host is unknown", () => {
  const o = deriveOverseer("acme/api", null, null, NOW);
  assert.deepEqual([o.state, o.dir, o.dispatched], ["unknown", null, []]);
});

test("dispatched: every issue, or PR without one, the engine started a run for", () => {
  const run = (issue: number | null, pr: number | null) => JSON.stringify({ ref: { issue, pr }, role: "implementer" });
  assert.deepEqual(dispatchedOf([run(12, null), run(12, 30), run(null, 41), run(7, null), "junk", "{}"]), [7, 12, 41]);
  assert.deepEqual(dispatchedOf([]), []);
});

test("quota text: the usage Paseo reported per provider, errors named", () => {
  const usage = { providers: { claude: { windows: [{ id: "5h", label: "5h", usedPct: 2.4 }, { id: "7d", label: "7d", usedPct: 65 }] }, antigravity: { error: "not signed in", windows: [] }, codex: { windows: [] } } };
  assert.equal(quotaText(JSON.stringify(usage)), "claude 5h 2%, 7d 65%; antigravity: not signed in");
  assert.equal(quotaText(null), null);
  assert.equal(quotaText("junk"), null);
});

test("state directory: the kit's root and an owner-name match, case-insensitive", () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: "/x" }), join("/x", "apm"));
  assert.equal(stateRoot({ HOME: "/h" }), join("/h", ".local", "state", "apm"));
  assert.equal(stateDirName("Acme/Widgets", ["acme-widgets", "other"]), "acme-widgets");
  assert.equal(stateDirName("acme/api", ["acme-widgets"]), null);
  assert.equal(ago(NOW - 3 * 24 * 3600_000, NOW), "3d ago");
});

test("readOverseers reads the engine's files in a state directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "apm-ov-"));
  const old = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = root;
    const dir = join(root, "apm", "acme-widgets");
    mkdirSync(join(dir, "runs"), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, "overseer.json"), JSON.stringify({ id: "a", host: "h", since: now, seen: now }));
    writeFileSync(join(dir, "engine.json"), JSON.stringify({ lastTick: now, intervalSeconds: 30 }));
    writeFileSync(join(dir, "usage.json"), JSON.stringify({ providers: { claude: { windows: [{ label: "5h", usedPct: 10 }] } } }));
    for (const n of [1, 2, 3]) writeFileSync(join(dir, "runs", `r${n}.json`), JSON.stringify({ ref: { issue: n, pr: null } }));
    const [w, a] = await readOverseers(["acme/widgets", "acme/api"]);
    assert.deepEqual([w.state, w.detail, w.dispatched, w.quota, w.dir], ["running", "overseer online", [1, 2, 3], "claude 5h 10%", dir]);
    assert.equal(a.state, "unknown");
  } finally {
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
    rmSync(root, { recursive: true, force: true });
  }
});
