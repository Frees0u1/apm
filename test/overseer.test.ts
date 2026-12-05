import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ago, deriveOverseer, dispatchedOf, quotaText, readOverseers, SCHEDULED_MS, type StateFiles, STALE_MS, stateDirName, stateRoot } from "../server/overseer.ts";

const NOW = Date.parse("2026-12-04T18:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const files = (f: Partial<StateFiles> = {}): StateFiles => ({
  pausedDispatch: null, paused: null, overseer: null, watch: null, dispatch: null, dispatchLog: null, agents: [], handled: [], quotas: [], ...f,
});
const lock = (msAgo: number) => JSON.stringify({ id: "abc", host: "mini", since: at(msAgo + 60_000), seen: at(msAgo) });
const derive = (f: Partial<StateFiles>, alive = () => true) => deriveOverseer("acme/widgets", "/s/acme-widgets", files(f), NOW, "mini", alive);

test("overseer state: the first rule that matches wins", () => {
  assert.equal(derive({}).state, "off");
  assert.equal(derive({}).detail, null); // never seen
  assert.equal(derive({ overseer: lock(5 * 60_000) }).state, "running");
  assert.equal(derive({ overseer: lock(STALE_MS + 1) }).state, "off");
  assert.equal(derive({ overseer: lock(9 * 3600_000) }).detail, "seen 9h ago");
  assert.equal(derive({ dispatch: JSON.stringify({ lastRunAt: NOW - 5 * 60_000 }) }).state, "scheduled");
  assert.equal(derive({ dispatch: JSON.stringify({ lastRunAt: NOW - SCHEDULED_MS - 1 }) }).state, "off");
  // Off names the newest sign of life: the dispatcher's run is newer than the stale lock here.
  assert.equal(derive({ overseer: lock(9 * 3600_000), dispatch: JSON.stringify({ lastRunAt: NOW - 2 * 3600_000 }) }).detail, "seen 2h ago");
  const paused = derive({ overseer: lock(60_000), paused: "2026-12-04T17:00:00Z claude: 5h 92%" });
  assert.deepEqual([paused.state, paused.detail, paused.quota], ["paused", "quota", "2026-12-04T17:00:00Z claude: 5h 92%"]);
  // Stopped wins, and says when an overseer is still online (it finishes only what the maintainer asks).
  assert.deepEqual([derive({ pausedDispatch: "", paused: "x", overseer: lock(60_000) }).state, derive({ pausedDispatch: "", overseer: lock(60_000) }).detail], ["stopped", "overseer online"]);
  assert.equal(derive({ pausedDispatch: "stop" }).detail, null);
  // A lock or a dispatcher run far in the future (a skewed clock) is not fresh forever.
  assert.equal(derive({ overseer: lock(-3 * STALE_MS) }).state, "off");
  assert.equal(derive({ dispatch: JSON.stringify({ lastRunAt: NOW + 3 * SCHEDULED_MS }) }).state, "off");
});

test("overseer state: no state directory on this host is unknown", () => {
  const o = deriveOverseer("acme/api", null, null, NOW);
  assert.deepEqual([o.state, o.dir, o.dispatched], ["unknown", null, []]);
});

test("overseer facts: lock, dispatcher time as ISO, watch only for the current overseer's live process here", () => {
  const o = derive({ overseer: lock(60_000), dispatch: JSON.stringify({ lastRunAt: NOW - 60_000 }), watch: JSON.stringify({ pid: 42, id: "abc", host: "mini" }) });
  assert.deepEqual([o.host, o.seen, o.dispatcherAt, o.watching], ["mini", at(60_000), at(60_000), true]);
  assert.equal(derive({ overseer: lock(60_000), watch: JSON.stringify({ pid: 42, id: "old", host: "mini" }) }).watching, false);
  assert.equal(derive({ overseer: lock(60_000), watch: JSON.stringify({ pid: 42, id: "abc", host: "other" }) }).watching, false);
  assert.equal(derive({ overseer: lock(60_000), watch: JSON.stringify({ pid: 42, id: "abc", host: "mini" }) }, () => false).watching, false);
  assert.equal(derive({ overseer: lock(STALE_MS + 1), watch: JSON.stringify({ pid: 42, id: "abc", host: "mini" }) }).watching, false);
  assert.equal(derive({ overseer: lock(60_000), watch: JSON.stringify({ pid: -1, id: "abc", host: "mini" }) }).watching, false);
  const anonymous = JSON.stringify({ host: "mini", since: at(120_000), seen: at(60_000) });
  assert.equal(derive({ overseer: anonymous, watch: JSON.stringify({ pid: 42, host: "mini" }) }).watching, false);
  // Unreadable JSON is treated as absent, never as a crash.
  assert.equal(derive({ overseer: "{not json", dispatch: "[]" }).state, "off");
});

test("dispatched: every record the overseer and the dispatcher keep, a PR tied to its issue once", () => {
  const n = dispatchedOf({
    handled: ["12\n13 # promoted\n\n0x10\n1e3\n", "7\n"],
    agents: ["#12 implementer awaiting-approval -> verify · since x\nPR #30 verifier pass -> maintainer · since x\n", "6 implementer revise running 2026\n#28 implementer design-review -> maintainer"],
    dispatch: JSON.stringify({ handled: { issue40: "t", pr41: "t", pr50: "t" }, lastRunAt: 1 }),
    dispatchLog: "[2026-12-04T01:00:00Z] start implement issue #44\n[t] start land issue #45 PR #50\n[t] nothing to do\n[t] start revise issue #45 PR #50\n",
  });
  assert.deepEqual(n, [6, 7, 12, 13, 28, 30, 40, 41, 44, 45]);
  assert.deepEqual(dispatchedOf({ handled: [], agents: [], dispatch: null, dispatchLog: null }), []);
});

test("quota text: cached usage per provider, errors named", () => {
  assert.equal(quotaText([JSON.stringify({ provider: "claude", windows: [{ name: "5h", usedPercent: 2 }, { name: "7d", usedPercent: 65 }] }), "junk", JSON.stringify({ provider: "agy", error: "not signed in", windows: [] })]),
    "claude 5h 2%, 7d 65%; agy: not signed in");
  assert.equal(quotaText([]), null);
});

test("state directory: the kit's root and an owner-name match, case-insensitive", () => {
  assert.equal(stateRoot({ XDG_STATE_HOME: "/x" }), join("/x", "apm"));
  assert.equal(stateRoot({ HOME: "/h" }), join("/h", ".local", "state", "apm"));
  assert.equal(stateDirName("Acme/Widgets", ["acme-widgets", "other"]), "acme-widgets");
  assert.equal(stateDirName("acme/api", ["acme-widgets"]), null);
  assert.equal(ago(NOW - 3 * 24 * 3600_000, NOW), "3d ago");
});

test("readOverseers reads a state directory with archived records", async () => {
  const root = mkdtempSync(join(tmpdir(), "apm-ov-"));
  const old = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = root;
    const dir = join(root, "apm", "acme-widgets");
    mkdirSync(join(dir, "previous", "2026-12-04T10-00-00-000Z"), { recursive: true });
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "overseer.json"), JSON.stringify({ id: "a", host: "h", since: new Date().toISOString(), seen: new Date().toISOString() }));
    writeFileSync(join(dir, "handled.txt"), "3\n");
    writeFileSync(join(dir, "previous", "2026-12-04T10-00-00-000Z", "handled.txt"), "1\n2\n");
    writeFileSync(join(dir, "quota-claude.json"), JSON.stringify({ provider: "claude", windows: [{ name: "5h", usedPercent: 10 }] }));
    const [w, a] = await readOverseers(["acme/widgets", "acme/api"]);
    assert.deepEqual([w.state, w.dispatched, w.quota, w.dir], ["running", [1, 2, 3], "claude 5h 10%", dir]);
    assert.equal(a.state, "unknown");
  } finally {
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
    rmSync(root, { recursive: true, force: true });
  }
});
