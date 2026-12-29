// The board's warm read worker (server/apm-worker.ts), driven with fake child processes: no real process starts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createApmWorker, fallbackArgs, parseCliJson, type ApmWorkerDeps, type WorkerChild } from "../server/apm-worker.ts";
import { INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER } from "../shared/install-marker.mjs";

type Fake = WorkerChild & { ev: EventEmitter; out: PassThrough; err: PassThrough; stdin: PassThrough; written: { id: number; op: string; args: unknown }[]; killed: number; ended: boolean; exit(code: number | null, stderr?: string): void };

function harness(over: Partial<ApmWorkerDeps> = {}, version = "1.0.0") {
  const children: Fake[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let tid = 0;
  const state = { cli: "/g/apm/bin/apm-flow.mjs", version, respond: true, unknown: new Set<string>(), bins: [] as string[], fallbackCalls: [] as string[][], fallbackOut: '{"from":"fallback"}' };
  const deps: ApmWorkerDeps = {
    spawn: (bin) => {
      state.bins.push(bin);
      const ev = new EventEmitter();
      const out = new PassThrough();
      const err = new PassThrough();
      const stdin = new PassThrough();
      const c = { ev, out, err, stdin, stdout: out, stderr: err, written: [] as Fake["written"], killed: 0, ended: false } as unknown as Fake;
      c.kill = () => { c.killed++; };
      c.on = ((event: string, fn: (...a: unknown[]) => void) => ev.on(event, fn)) as unknown as Fake["on"];
      c.exit = (code, stderr) => {
        if (stderr) err.write(stderr);
        setImmediate(() => ev.emit("close", code, null));
      };
      stdin.on("end", () => { c.ended = true; });
      stdin.on("data", (d: Buffer) => {
        for (const line of String(d).split("\n").filter(Boolean)) {
          const req = JSON.parse(line);
          c.written.push(req);
          if (!state.respond) continue;
          // An older `engine serve` answers an op it does not know with this error reply.
          if (state.unknown.has(req.op)) { out.write(`${JSON.stringify({ id: req.id, ok: false, error: `unknown op ${req.op}` })}\n`); continue; }
          if (req.op === "runs" && req.args?.recentDays && state.unknown.has("runs:recentDays")) { out.write(`${JSON.stringify({ id: req.id, ok: false, error: "runs: unknown arg recentDays" })}\n`); continue; }
          const json = req.op === "hello" ? { protocol: 4, version: state.version } : { op: req.op, args: req.args };
          out.write(`${JSON.stringify({ id: req.id, ok: true, json })}\n`);
        }
      });
      children.push(c);
      return c;
    },
    locate: async () => state.cli,
    versionAt: () => state.version,
    fallback: async (_checkout, args) => { state.fallbackCalls.push(args); return state.fallbackOut; },
    setTimer: (fn, ms) => { timers.set(++tid, { fn, ms }); return tid; },
    clearTimer: (h) => void timers.delete(h as number),
    log: () => {},
    ...over,
  };
  const fire = (ms: number) => { for (const [k, t] of [...timers]) if (t.ms === ms) { timers.delete(k); t.fn(); } };
  return { deps, children, timers, state, fire, worker: createApmWorker(deps) };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test("apm worker: many polls for one checkout spawn one worker, and the first request is hello", async () => {
  const h = harness();
  for (let i = 0; i < 5; i++) await h.worker.read("/c", "panel-live");
  await Promise.all([h.worker.read("/c", "merge-queue"), h.worker.read("/c", "runs", { attention: true, limit: 50 })]);
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].written[0].op, "hello");
  assert.deepEqual(h.children[0].written.slice(1).map((r) => r.op), ["panel-live", "panel-live", "panel-live", "panel-live", "panel-live", "merge-queue", "runs"]);
  assert.deepEqual(h.children[0].written.at(-1)?.args, { attention: true, limit: 50 });
  assert.equal(h.state.fallbackCalls.length, 0);
  h.worker.stop();
});

test("apm worker: a second checkout gets its own worker", async () => {
  const h = harness();
  await h.worker.read("/a", "panel-live");
  await h.worker.read("/b", "panel-live");
  assert.equal(h.children.length, 2);
  h.worker.stop();
  assert.deepEqual(h.children.map((c) => c.killed), [1, 1]);
});

test("apm worker: an exit gives a respawn and the next request still answers", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  h.children[0].exit(1);
  await settle();
  const r = await h.worker.read("/c", "panel-live");
  assert.equal(h.children.length, 2);
  assert.equal((r as { op: string }).op, "panel-live");
  assert.equal(h.state.fallbackCalls.length, 0);
  h.worker.stop();
});

test("apm worker: a worker that exits under a request restarts once, then the one-shot fallback answers with the matching arguments", async () => {
  const h = harness();
  h.state.respond = false;
  const p = h.worker.read("/c", "merge-queue");
  await settle();
  h.children[0].exit(1);
  await settle();
  h.children[1].exit(1);
  assert.deepEqual(await p, { from: "fallback" });
  assert.equal(h.children.length, 2);
  assert.deepEqual(h.state.fallbackCalls, [["engine", "merge-queue", "--json"]]);
});

test("apm worker: INSTALL_IN_PROGRESS_EXIT with the marker restarts the worker", async () => {
  const h = harness();
  h.state.respond = false;
  const p = h.worker.read("/c", "panel-live");
  await settle();
  h.state.respond = true;
  h.children[0].exit(INSTALL_IN_PROGRESS_EXIT, `${INSTALL_IN_PROGRESS_MARKER}\n`);
  const r = await p;
  assert.equal(h.children.length, 2);
  assert.equal((r as { op: string }).op, "panel-live");
  h.worker.stop();
});

test("apm worker: a changed CLI path restarts the worker", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  h.state.cli = "/bundled/bin/apm-flow.mjs";
  await h.worker.read("/c", "panel-live");
  assert.equal(h.children.length, 2);
  assert.equal(h.children[0].killed, 1);
  h.worker.stop();
});

test("apm worker: a changed installed version restarts the worker", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  h.state.version = "1.0.1";
  await h.worker.read("/c", "panel-live");
  assert.equal(h.children.length, 2);
  assert.equal(h.children[0].killed, 1);
  h.worker.stop();
});

test("apm worker: a timeout rejects the requests waiting on that worker, starts no fallback, and the next read spawns a new worker", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  h.state.respond = false;
  const a = h.worker.read("/c", "panel-live");
  const b = h.worker.read("/c", "merge-queue");
  await settle();
  h.fire(60_000);
  await assert.rejects(a, /timed out/);
  await assert.rejects(b, /a request timed out/);
  assert.equal(h.children[0].killed, 1);
  assert.equal(h.state.fallbackCalls.length, 0);
  h.state.respond = true;
  const r = await h.worker.read("/c", "panel-live");
  assert.equal((r as { op: string }).op, "panel-live");
  assert.equal(h.children.length, 2);
  h.worker.stop();
});

test("apm worker: an error reply rejects with its message; a line that is not JSON is skipped; no restart, no fallback", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  h.children[0].stdin.removeAllListeners("data");
  h.children[0].stdin.on("data", (d: Buffer) => {
    const req = JSON.parse(String(d));
    h.children[0].out.write(`not json\n${JSON.stringify({ id: req.id, ok: false, error: "no config" })}\n`);
  });
  await assert.rejects(h.worker.read("/c", "config-view"), /no config/);
  assert.equal(h.children.length, 1);
  assert.equal(h.state.fallbackCalls.length, 0);
  h.worker.stop();
});

test("apm worker: no idle timer is armed after a served read, and the worker stays up", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  assert.equal(h.timers.size, 0);
  for (const ms of new Set([...h.timers.values()].map((t) => t.ms))) h.fire(ms);
  assert.equal(h.children[0].killed, 0);
  assert.equal(h.worker.workerCount(), 1);
  await h.worker.read("/c", "panel-live");
  assert.equal(h.children.length, 1);
  h.worker.stop();
});

test("apm worker: warm starts a worker with hello before any read, and the first read reuses it", async () => {
  const h = harness();
  await h.worker.warm(["/a", "/b"]);
  assert.equal(h.children.length, 2);
  assert.deepEqual(h.children.map((c) => c.written.map((r) => r.op)), [["hello"], ["hello"]]);
  await h.worker.read("/a", "panel-live");
  assert.equal(h.children.length, 2);
  assert.deepEqual(h.children[0].written.map((r) => r.op), ["hello", "panel-live"]);
  h.worker.stop();
});

test("apm worker: warm at once followed by a read spawns one worker", async () => {
  const h = harness();
  const warming = h.worker.warm(["/c"]);
  await h.worker.read("/c", "panel-live");
  await warming;
  assert.equal(h.children.length, 1);
  h.worker.stop();
});

test("apm worker: warm with a shorter list ends the worker of the checkout it leaves out", async () => {
  const h = harness();
  await h.worker.warm(["/a", "/b"]);
  await h.worker.warm(["/a"]);
  assert.deepEqual(h.children.map((c) => c.killed), [0, 1]);
  assert.equal(h.worker.workerCount(), 1);
  assert.equal(h.children.length, 2);
  h.worker.stop();
});

test("apm worker: an older warm that finishes after a newer one leaves no worker for a removed checkout", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness();
  const locate = h.deps.locate;
  let calls = 0;
  // The first locate (warm A) waits; later ones answer at once.
  h.deps.locate = async () => { if (++calls === 1) await gate; return locate(); };
  const worker = createApmWorker(h.deps);
  const a = worker.warm(["/a", "/b"]);
  await worker.warm(["/a"]);
  release?.();
  await a;
  assert.equal(worker.workerCount(), 1);
  assert.equal(h.children.filter((c) => c.killed === 0).length, 1);
  worker.stop();
});

test("apm worker: warm after stop() spawns nothing", async () => {
  const h = harness();
  h.worker.stop();
  await h.worker.warm(["/c"]);
  assert.equal(h.children.length, 0);
});

test("apm worker: a warm whose start fails rejects nothing and logs", async () => {
  const logs: string[] = [];
  const none = harness({ locate: async () => null, log: (m) => logs.push(m) });
  await none.worker.warm(["/c"]);
  assert.equal(none.children.length, 0);
  assert.equal(logs.length, 1);
  const thrown = harness({ spawn: () => { throw new Error("spawn boom"); } });
  await thrown.worker.warm(["/c"]);
  assert.equal(thrown.worker.workerCount(), 0);
});

test("apm worker: stop() ends every worker, and a later read uses the one-shot fallback with no spawn", async () => {
  const h = harness();
  await h.worker.read("/a", "panel-live");
  await h.worker.read("/b", "panel-live");
  h.worker.stop();
  assert.deepEqual(h.children.map((c) => c.killed), [1, 1]);
  assert.equal(h.worker.workerCount(), 0);
  assert.deepEqual(await h.worker.read("/a", "config-view"), { from: "fallback" });
  assert.equal(h.children.length, 2);
  assert.deepEqual(h.state.fallbackCalls, [["config", "--view", "--json"]]);
  // No timer is left behind by the stopped workers.
  assert.equal(h.timers.size, 0);
});

test("apm worker: a CLI that cannot be found goes straight to the fallback", async () => {
  const h = harness({ locate: async () => null });
  assert.deepEqual(await h.worker.read("/c", "merge-queue"), { from: "fallback" });
  assert.equal(h.children.length, 0);
});

test("apm worker: the fallback takes JSON from a failed run's stdout (config --view with an invalid layer)", async () => {
  const h = harness({ locate: async () => null, fallback: async () => { throw Object.assign(new Error("exit 1"), { stdout: '{"errors":["bad"]}' }); } });
  assert.deepEqual(await h.worker.read("/c", "config-view"), { errors: ["bad"] });
  const g = harness({ locate: async () => null, fallback: async () => { throw Object.assign(new Error("exit 1"), { stdout: "oops" }); } });
  await assert.rejects(g.worker.read("/c", "config-view"), /exit 1/);
});

test("apm worker: an older engine serve that does not know permission-view gets the one-shot config view, with no restart (AC-5)", async () => {
  const h = harness();
  h.state.unknown.add("permission-view");
  h.state.fallbackOut = '{"permissionRules":[{"role":"implementer"}],"permissionEntries":[]}';
  assert.deepEqual(await h.worker.read("/c", "permission-view"), { permissionRules: [{ role: "implementer" }], permissionEntries: [] });
  assert.deepEqual(h.state.fallbackCalls, [["config", "--view", "--json"]]);
  assert.equal(h.children.length, 1, "the worker stays; no restart");
  // The worker still answers the ops it knows.
  assert.equal(((await h.worker.read("/c", "config-view")) as { op: string }).op, "config-view");
  assert.equal(h.state.fallbackCalls.length, 1);
  h.worker.stop();
});

test("apm worker: an older engine serve that does not know config-page is read through config-view on the same worker (AC-5)", async () => {
  const h = harness();
  h.state.unknown.add("config-page");
  assert.equal(((await h.worker.read("/c", "config-page")) as { op: string }).op, "config-view");
  assert.equal(h.children.length, 1, "no restart");
  assert.deepEqual(h.state.fallbackCalls, [], "no one-shot run");
  assert.deepEqual(h.children[0].written.slice(1).map((r) => r.op), ["config-page", "config-view"]);
  h.worker.stop();
});

test("apm worker: an older engine serve that does not know supervisor-summary falls back to one-shot supervisor summary with no restart (#2450)", async () => {
  const h = harness();
  h.state.unknown.add("supervisor-summary");
  h.state.fallbackOut = '{"since":"2026-12-28T00:00:00.000Z","swaps":1,"permissions":{"approved":2,"escalated":0},"code":{"approved":1,"escalated":0},"defects":[]}';
  const got = await h.worker.read("/c", "supervisor-summary", { since: "2026-12-28T00:00:00.000Z" });
  assert.equal((got as { swaps: number }).swaps, 1);
  assert.deepEqual(h.state.fallbackCalls, [["supervisor", "summary", "--json", "--since", "2026-12-28T00:00:00.000Z"]]);
  assert.equal(h.children.length, 1, "the worker stays; no restart");
  assert.equal(((await h.worker.read("/c", "merge-queue")) as { op: string }).op, "merge-queue");
  assert.equal(h.state.fallbackCalls.length, 1);
  h.worker.stop();
});

test("apm worker: an older engine serve that does not know runs recentDays retries without recentDays on the same worker (#2450)", async () => {
  const h = harness();
  h.state.unknown.add("runs:recentDays");
  const got = await h.worker.read("/c", "runs", { all: true, since: "24h", recentDays: true, limit: 50 }) as { op: string; args: Record<string, unknown> };
  assert.equal(got.op, "runs");
  assert.deepEqual(got.args, { all: true, since: "24h", limit: 50 });
  assert.equal(h.children.length, 1, "the worker stays; no restart");
  assert.deepEqual(h.state.fallbackCalls, [], "no one-shot fallback");
  h.worker.stop();
});

test("apm worker: the fallback arguments match each worker op", () => {
  assert.deepEqual(fallbackArgs("panel-live"), ["engine", "panel", "--live", "--json"]);
  for (const part of ["status", "inbox", "runs", "runtime", "sidebar"] as const) assert.deepEqual(fallbackArgs(`panel-${part}`), ["engine", "panel", "--live", "--part", part, "--json"]);
  assert.deepEqual(fallbackArgs("merge-queue"), ["engine", "merge-queue", "--json"]);
  assert.deepEqual(fallbackArgs("config-view"), ["config", "--view", "--json"]);
  assert.deepEqual(fallbackArgs("permission-view"), ["config", "--view", "--json"]);
  assert.deepEqual(fallbackArgs("config-page"), ["config", "--view", "--json"]);
  assert.deepEqual(fallbackArgs("supervisor-summary", { since: "2026-12-28T00:00:00.000Z" }), ["supervisor", "summary", "--json", "--since", "2026-12-28T00:00:00.000Z"]);
  assert.deepEqual(fallbackArgs("supervisor-summary"), ["supervisor", "summary", "--json"]);
  assert.deepEqual(fallbackArgs("runs", { all: true, since: "24h", before: "f49", limit: 50 }), ["engine", "runs", "--rows", "--json", "--all", "--since", "24h", "--before", "f49", "--limit", "50"]);
  assert.deepEqual(fallbackArgs("runs", { attention: true, limit: 50 }), ["engine", "runs", "--rows", "--json", "--attention", "--limit", "50"]);
});

test("apm worker: an EPIPE error on a gone worker's stdin is handled, not thrown, and the request restarts (#1489)", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  // The child died, and its stdin fails on the next write before 'close' ran.
  h.children[0].stdin.removeAllListeners("data");
  h.children[0].stdin.on("data", () => h.children[0].stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
  const r = await h.worker.read("/c", "merge-queue");
  assert.equal(h.children.length, 2);
  assert.equal((r as { op: string }).op, "merge-queue");
  assert.equal(h.children[0].killed, 1);
  h.worker.stop();
});

test("apm worker: when the runtime cannot start (ENOENT), the restart and every later worker use node from PATH", async () => {
  const h = harness({ execPath: "/gone/electron" });
  h.state.respond = false;
  const p = h.worker.read("/c", "panel-live");
  await settle();
  h.state.respond = true;
  h.children[0].ev.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  const r = await p;
  assert.equal((r as { op: string }).op, "panel-live");
  assert.deepEqual(h.state.bins, ["/gone/electron", "node"]);
  assert.equal(h.state.fallbackCalls.length, 0);
  h.worker.stop();
  const g = harness({ execPath: "/gone/electron" });
  g.state.respond = false;
  const q = g.worker.read("/c", "panel-live");
  await settle();
  g.state.respond = true;
  g.children[0].ev.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
  await q;
  await g.worker.read("/other", "panel-live");
  assert.deepEqual(g.state.bins, ["/gone/electron", "node", "node"]);
  g.worker.stop();
});

test("apm worker: drop() closes the readline interface and detaches its stdout listeners (#1630)", async () => {
  const h = harness();
  await h.worker.read("/c", "panel-live");
  const stdout = h.children[0].out;
  assert.ok(stdout.listenerCount("data") > 0, "readline listens on stdout while the worker runs");
  h.worker.stop();
  assert.equal(stdout.listenerCount("data"), 0, "drop() closes readline and detaches stdout listeners");
});

test("parseCliJson: parses valid JSON, recovers JSON stdout on non-zero exit, and rethrows original error otherwise", async () => {
  assert.deepEqual(await parseCliJson(async () => '{"ok":true}'), { ok: true });
  const withJson = Object.assign(new Error("exit 1"), { stdout: '{"errors":["bad"]}' });
  assert.deepEqual(await parseCliJson(async () => { throw withJson; }), { errors: ["bad"] });
  const withText = Object.assign(new Error("exit 1"), { stdout: "not json" });
  await assert.rejects(parseCliJson(async () => { throw withText; }), (e) => e === withText);
  const noStdout = new Error("spawn failed");
  await assert.rejects(parseCliJson(async () => { throw noStdout; }), (e) => e === noStdout);
});
