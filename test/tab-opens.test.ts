// The tab open log: the sanitizer and the summary (shared/tab-opens.mjs), the board server's writer with a fake file system and
// clock (server/tab-opens.ts) and the client's send (client/tab-open-log.ts). The kit side is in test/workflow-tab-opens.test.mjs.
// Nothing here opens a port, a socket or a real state directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { logTabOpens, tabOpenPayload } from "../client/tab-open-log.ts";
import { createTabTimings, TAB } from "../client/tab-timings.ts";
import { createTabOpenLog, type TabOpenFs } from "../server/tab-opens.ts";
import { createRpcTimings } from "../server/rpc-timings.ts";
import { dayFile, expiredDays, KEEP_DAYS, MAX_PER_DAY, sanitizeTabOpen, summarizeTabOpens, tabOpenLags, TAB_LABELS } from "../shared/tab-opens.mjs";
import { tabOpenRecord } from "../shared/tab-open-contract.ts";

const REPO = "acme/board";
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

const good = (over: Record<string, unknown> = {}) => ({
  tab: "Tasks", mode: null, repo: REPO, cold: true, first: "live", totalMs: 420, lastDataMs: 300, renderMs: 120,
  rpcs: [{ name: "apm.board.prs", ms: 250, status: "ok" }], subs: [{ name: "apm.runs.feed", ms: 300, status: "ok" }], ...over,
});

test("the RPC has a name that the plugin accepts (lower case only) and is wired on both sides", () => {
  assert.equal(tabOpenRecord.name, "apm.tab-opens.record");
  assert.match(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.server.ts"), "utf8"), /handle\(tabOpenRecord,/);
});

test("the tab labels of the log are the tab names of the client", () => {
  assert.deepEqual([...TAB_LABELS].sort(), Object.values(TAB).sort());
});

test("sanitizer: a good record passes with the allowlisted fields only", () => {
  const r = sanitizeTabOpen({ ...good(), extra: "x", id: 7 }, REPO);
  assert.deepEqual(r, good());
});

test("sanitizer: a home path, free text, extra keys and numbers out of bounds never reach the line", () => {
  const home = "/Users/someone/private/project";
  // Extra keys and a long string in an unknown field are dropped, the rest is kept.
  const kept = JSON.stringify(sanitizeTabOpen({ ...good(), note: home, path: home, rpcs: [{ name: "apm.board.prs", ms: 1, status: "ok", detail: home }] }, REPO));
  assert.ok(!kept.includes("someone") && !kept.includes("private"), kept);
  // A record with free text in an allowlisted field is dropped as a whole.
  for (const bad of [
    good({ tab: home }), good({ mode: home }), good({ first: home }), good({ repo: home }), good({ rpcs: [{ name: home, ms: 1, status: "ok" }] }),
    good({ subs: [{ name: "a".repeat(200), ms: 1, status: "ok" }] }), good({ rpcs: [{ name: "x", ms: 1, status: home }] }),
    good({ totalMs: -1 }), good({ totalMs: 600_001 }), good({ renderMs: Number.NaN }), good({ lastDataMs: "5" }), good({ cold: "yes" }),
    good({ rpcs: Array.from({ length: 41 }, () => ({ name: "x", ms: 1, status: "ok" })) }), good({ rpcs: "x" }), null, "text", 5,
  ]) assert.equal(sanitizeTabOpen(bad, REPO), null, JSON.stringify(bad));
});

test("sanitizer: a part name is a contract name; a token-shaped or personal word is refused", () => {
  for (const name of ["ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8", "someone", "host.local", "apm", "apm.Upper", "apm..x", "apm.a.b.c.d.e.f", "apm.x/y"]) {
    assert.equal(sanitizeTabOpen(good({ rpcs: [{ name, ms: 1, status: "ok" }] }), REPO), null, name);
    assert.equal(sanitizeTabOpen(good({ subs: [{ name, ms: 1, status: "ok" }] }), REPO), null, name);
  }
  assert.ok(sanitizeTabOpen(good({ subs: [{ name: "apm.for-you", ms: 1, status: "ok" }, { name: "apm.engine.status", ms: null, status: "pending" }] }), REPO));
});

test("sanitizer: a record of another repository is refused, the case of the name does not matter", () => {
  assert.equal(sanitizeTabOpen(good({ repo: "other/repo" }), REPO), null);
  assert.ok(sanitizeTabOpen(good({ repo: "Acme/Board" }), REPO));
});

test("sanitizer: numbers are rounded and a pending part has no time", () => {
  const r = sanitizeTabOpen(good({ totalMs: 420.6, rpcs: [{ name: "apm.x", ms: null, status: "pending" }] }), REPO);
  assert.equal(r?.totalMs, 421);
  assert.equal(r?.rpcs[0].ms, null);
});

function fakeFs(dirs: string[]) {
  const files = new Map<string, string>();
  const dirSet = new Set(dirs);
  const ops: TabOpenFs & { files: Map<string, string>; mkdirs: string[] } = {
    files, mkdirs: [],
    isDir: (d) => dirSet.has(d),
    mkdir: (d) => { ops.mkdirs.push(d); dirSet.add(d); },
    list: (d) => [...files.keys()].filter((f) => path.dirname(f) === d).map((f) => path.basename(f)),
    lines: (f) => (files.get(f) ?? "").split("\n").filter(Boolean).length,
    append: (f, line) => void files.set(f, (files.get(f) ?? "") + line),
    remove: (f) => void files.delete(f),
  };
  return ops;
}

function writer(now: { t: number }, ffs = fakeFs(["/state/acme-board"])) {
  const record = createTabOpenLog({ stateDir: (repo) => (repo === REPO ? "/state/acme-board" : null), fs: ffs, now: () => now.t });
  return { record, ffs };
}

test("server: an accepted record is one line in the day file with a server time", () => {
  const now = { t: T0 };
  const { record, ffs } = writer(now);
  assert.equal(record(REPO, good()), true);
  const file = `/state/acme-board/tab-opens/${dayFile(T0)}`;
  const lines = (ffs.files.get(file) ?? "").trim().split("\n");
  assert.equal(lines.length, 1);
  // No timer is wired here, so every RPC part has an unknown server time.
  assert.deepEqual(JSON.parse(lines[0]), { at: new Date(T0).toISOString(), ...good({ rpcs: [{ name: "apm.board.prs", ms: 250, status: "ok", serverMs: null }] }) });
});

// A server with a timer: calls in the ring, and a record that arrives at T0.
function timedWriter(calls: { name: string; start: number; end: number }[]) {
  const now = { t: T0 };
  const timings = createRpcTimings({ now: () => now.t });
  for (const c of calls) { now.t = c.start; const done = timings.time(c.name, () => { now.t = c.end; return 1; }); done(); }
  now.t = T0;
  const ffs = fakeFs(["/state/acme-board"]);
  const record = createTabOpenLog({ stateDir: () => "/state/acme-board", fs: ffs, now: () => now.t, timings });
  const stored = () => (ffs.files.get(`/state/acme-board/tab-opens/${dayFile(T0)}`) ?? "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { record, stored };
}
const part = (name: string, over: Record<string, unknown> = {}) => ({ name, ms: 250, status: "ok", sinceEndMs: 100, ...over });

test("server: an RPC part with one matching handler call gets its server time; the lag field is not stored", () => {
  const { record, stored } = timedWriter([{ name: "apm.board.prs", start: T0 - 400, end: T0 - 300 }]);
  assert.equal(record(REPO, good({ rpcs: [part("apm.board.prs")] })), true);
  assert.deepEqual(stored()[0].rpcs, [{ name: "apm.board.prs", ms: 250, status: "ok", serverMs: 100 }]);
});

test("server: no match, two matches, a cached or pending part, no lag or a call outside the window give null", () => {
  const two = timedWriter([{ name: "apm.a", start: T0 - 400, end: T0 - 300 }, { name: "apm.a", start: T0 - 390, end: T0 - 310 }, { name: "apm.b", start: T0 - 400, end: T0 - 300 }]);
  two.record(REPO, good({ rpcs: [
    part("apm.a"), // two calls fit: unknown, not a guess
    part("apm.none"), // no call of that name
    part("apm.b", { status: "cached", ms: 0 }), part("apm.b", { status: "pending", ms: null }), // no answer from the server
    part("apm.b", { sinceEndMs: undefined }), // an older client sends no lag
  ] }));
  assert.deepEqual(two.stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null, null, null, null, null]);
  // A record that comes later than MAX_LAG_MS after the answer, a call that ended after the part, and a call longer than the round trip.
  // The window is 30 s: a 40 s old call stays null, while a 12 s old call of a slow open matches.
  const late = timedWriter([{ name: "apm.late", start: T0 - 40_000, end: T0 - 39_900 }, { name: "apm.after", start: T0 - 50, end: T0 - 10 }, { name: "apm.long", start: T0 - 900, end: T0 - 300 }]);
  late.record(REPO, good({ rpcs: [part("apm.late"), part("apm.after"), part("apm.long")] }));
  assert.deepEqual(late.stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null, null, null]);
});

test("server: a fast read matches although whole-ms clocks make the call 1 ms longer than its round trip", () => {
  const { record, stored } = timedWriter([{ name: "apm.fast", start: T0 - 305, end: T0 - 300 }]);
  record(REPO, good({ rpcs: [part("apm.fast", { ms: 4 })] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [5]);
});

test("server: a call matches one part at most", () => {
  const { record, stored } = timedWriter([{ name: "apm.a", start: T0 - 400, end: T0 - 300 }]);
  record(REPO, good({ rpcs: [part("apm.a"), part("apm.a")] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [100, null]);
});

test("server: an error part gets null, also when a call of another client with the same name fits", () => {
  // The part failed before its handler ran (no own call in the ring). The one call in the window belongs to another board.
  const { record, stored } = timedWriter([{ name: "apm.a", start: T0 - 400, end: T0 - 300 }]);
  record(REPO, good({ rpcs: [part("apm.a", { status: "error", ms: 500 })] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null]);
});

test("server: a call that ends 1 ms past the estimated end of the part still matches; 3 ms past does not", () => {
  const near = timedWriter([{ name: "apm.a", start: T0 - 150, end: T0 - 99 }]);
  near.record(REPO, good({ rpcs: [part("apm.a", { ms: 60 })] }));
  assert.deepEqual(near.stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [51]);
  const far = timedWriter([{ name: "apm.a", start: T0 - 150, end: T0 - 97 }]);
  far.record(REPO, good({ rpcs: [part("apm.a", { ms: 60 })] }));
  assert.deepEqual(far.stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null]);
});

test("server: the window bounds the transport time, not a late send: a record sent 30 s after the answer still matches", () => {
  const { record, stored } = timedWriter([{ name: "apm.a", start: T0 - 30_200, end: T0 - 30_100 }]);
  record(REPO, good({ rpcs: [part("apm.a", { sinceEndMs: 30_000 })] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [100]);
});

test("server: a slow For you open records the server time of each supported RPC past the old 10 s window (#2608 AC-1)", () => {
  // Each For you read ends about 12 s before the client answer (a 13,469 ms style slow open). A second board asks for
  // the same reads at the same time, but its calls run longer than the round trip, so only the own call of each name fits.
  const calls = [
    { name: "apm.prs", start: T0 - 12_900, end: T0 - 12_100 },
    { name: "apm.prs", start: T0 - 26_000, end: T0 - 11_600 },
    { name: "apm.prs.preview", start: T0 - 12_500, end: T0 - 12_300 },
    { name: "apm.prs.preview", start: T0 - 26_000, end: T0 - 11_000 },
    { name: "apm.supervisor.summary", start: T0 - 12_800, end: T0 - 12_400 },
    { name: "apm.supervisor.summary", start: T0 - 25_000, end: T0 - 10_500 },
  ];
  const { record, stored } = timedWriter(calls);
  const rpcs = [
    part("apm.prs", { ms: 13_400, sinceEndMs: 100 }),
    part("apm.prs.preview", { ms: 13_400, sinceEndMs: 200 }),
    part("apm.supervisor.summary", { ms: 13_400, sinceEndMs: 150 }),
  ];
  record(REPO, good({ tab: "For you", rpcs }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [800, 200, 400]);
});

test("server: a fast open keeps its own time when another board polled the same read 15 s earlier", () => {
  // Board A opens with a 200 ms round trip. Board B polled the same read 15 s earlier and took 20 ms. Both calls end
  // inside the 30 s window, but B started before A sent its request, so only the own call fits.
  const { record, stored } = timedWriter([
    { name: "apm.prs", start: T0 - 300, end: T0 - 280 },
    { name: "apm.prs", start: T0 - 15_300, end: T0 - 15_280 },
  ]);
  record(REPO, good({ tab: "For you", rpcs: [part("apm.prs", { ms: 200, sinceEndMs: 100 })] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [20]);
});

test("server: two realistic concurrent calls of the same read give null, not a guess", () => {
  // Both boards send at the same time and both calls fit by name, time and duration. The match keeps its guard and
  // takes neither call, so the part stays null.
  const { record, stored } = timedWriter([
    { name: "apm.prs", start: T0 - 12_900, end: T0 - 12_100 },
    { name: "apm.prs", start: T0 - 12_850, end: T0 - 12_050 },
  ]);
  record(REPO, good({ tab: "For you", rpcs: [part("apm.prs", { ms: 13_400, sinceEndMs: 100 })] }));
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null]);
});

test("server: a cached, pending or error part, a part with no match and an older client keep null and never show 0 (#2608 AC-2)", () => {
  const { record, stored } = timedWriter([{ name: "apm.prs", start: T0 - 400, end: T0 - 300 }]);
  record(REPO, good({ tab: "For you", rpcs: [
    part("apm.prs", { status: "cached", ms: 0 }),
    part("apm.prs", { status: "pending", ms: null }),
    part("apm.prs", { status: "error", ms: 500 }),
    part("apm.none", { ms: 250 }),
    part("apm.prs", { sinceEndMs: undefined }),
  ] }));
  const got = stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs);
  assert.deepEqual(got, [null, null, null, null, null]);
  for (const v of got) assert.ok(v === null && v !== 0);
});

test("server: a cold and a warm For you open each record the three supported RPCs (#2608 AC-3)", () => {
  const open = (cold: boolean) => {
    const { record, stored } = timedWriter([
      { name: "apm.prs", start: T0 - 900, end: T0 - 300 },
      { name: "apm.prs.preview", start: T0 - 800, end: T0 - 350 },
      { name: "apm.supervisor.summary", start: T0 - 1_000, end: T0 - 500 },
    ]);
    const rpcs = [
      part("apm.prs", { ms: 700 }),
      part("apm.prs.preview", { ms: 600 }),
      part("apm.supervisor.summary", { ms: 800 }),
    ];
    record(REPO, good({ tab: "For you", cold, first: "live", rpcs }));
    return stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs);
  };
  assert.deepEqual(open(true), [600, 450, 500]);
  assert.deepEqual(open(false), [600, 450, 500]);
});

test("sanitizer: sinceEndMs and a client serverMs never reach the record; tabOpenLags reads the lag in range only", () => {
  const raw = good({ rpcs: [{ name: "apm.a", ms: 5, status: "ok", sinceEndMs: 40, serverMs: 1 }, { name: "apm.b", ms: 5, status: "ok", sinceEndMs: -3, serverMs: 2 }, { name: "apm.c", ms: 5, status: "ok" }] });
  const r = sanitizeTabOpen(raw, REPO)!;
  assert.deepEqual(r.rpcs, [{ name: "apm.a", ms: 5, status: "ok" }, { name: "apm.b", ms: 5, status: "ok" }, { name: "apm.c", ms: 5, status: "ok" }]);
  assert.deepEqual(tabOpenLags(raw), [40, undefined, undefined]);
  // A client that forges serverMs gets null from the server, not its own number.
  const { record, stored } = timedWriter([]);
  record(REPO, raw);
  assert.deepEqual(stored()[0].rpcs.map((p: { serverMs: number | null }) => p.serverMs), [null, null, null]);
});

test("rpc timings: the real clock is monotonic, so a time is never negative", () => {
  const real = createRpcTimings();
  const run = real.time("apm.x", () => 1);
  for (let i = 0; i < 50; i++) run();
  assert.deepEqual(real.match([{ name: "apm.x", ms: 1000, status: "ok" }], [0]).map((v) => v === null || v >= 0), [true]);
  // The default clock is performance.now: a step of Date.now cannot move it.
  const realDateNow = Date.now;
  Date.now = () => realDateNow() - 3_600_000;
  try {
    for (let i = 0; i < 5; i++) run();
    assert.ok(real.match([{ name: "apm.x", ms: 1000, status: "ok" }], [0]).every((v) => v === null || (v >= 0 && v < 1000)));
  } finally {
    Date.now = realDateNow;
  }
});

test("rpc timings: a handler keeps its value, rejection and synchronous throw; the ring is bounded", async () => {
  const clock = { t: 0 };
  const timings = createRpcTimings({ now: () => clock.t, size: 3 });
  assert.equal(await timings.time("apm.ok", async (x: number) => { clock.t += 7; return x + 1; })(1), 2);
  await assert.rejects(timings.time("apm.bad", async () => { clock.t += 5; throw new Error("no"); })(), /no/);
  assert.throws(() => timings.time("apm.sync", () => { throw new Error("sync"); })(), /sync/);
  assert.equal(timings.time("apm.plain", () => "v")(), "v");
  assert.equal(timings.size(), 3);
});

test("server: no state directory means no log, and none is created", () => {
  const now = { t: T0 };
  const { record, ffs } = writer(now, fakeFs([]));
  assert.equal(record(REPO, good()), false);
  assert.equal(record("other/repo", good({ repo: "other/repo" })), false);
  assert.deepEqual(ffs.mkdirs, []);
  assert.equal(ffs.files.size, 0);
});

test("server: a record that fails the allowlist is dropped", () => {
  const { record, ffs } = writer({ t: T0 });
  assert.equal(record(REPO, good({ tab: "/Users/x" })), false);
  assert.equal(ffs.files.size, 0);
});

test("server: a failing mkdir, prune or append is no log and does not throw; the next record tries again", () => {
  for (const op of ["mkdir", "list", "append"] as const) {
    const now = { t: T0 };
    const { record, ffs } = writer(now);
    const real = ffs[op];
    let fail = true;
    (ffs as Record<string, unknown>)[op] = (...a: unknown[]) => { if (fail) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return (real as (...x: unknown[]) => unknown)(...a); };
    assert.doesNotThrow(() => assert.equal(record(REPO, good()), false), op);
    assert.equal(ffs.files.size, 0, op);
    fail = false;
    assert.equal(record(REPO, good()), true, op);
    assert.equal(ffs.files.size, 1, op);
  }
});

test("server: at most MAX_PER_DAY records a day, and a new day starts a new file", () => {
  const now = { t: T0 };
  const { record, ffs } = writer(now);
  for (let i = 0; i < MAX_PER_DAY; i++) assert.equal(record(REPO, good()), true);
  assert.equal(record(REPO, good()), false);
  assert.equal(ffs.lines(`/state/acme-board/tab-opens/${dayFile(T0)}`), MAX_PER_DAY);
  now.t += DAY;
  assert.equal(record(REPO, good()), true);
  assert.equal(ffs.files.size, 2);
});

test("server: the count survives a restart (it counts the lines of the file)", () => {
  const now = { t: T0 };
  const first = writer(now);
  for (let i = 0; i < MAX_PER_DAY - 1; i++) first.record(REPO, good());
  const second = writer(now, first.ffs);
  assert.equal(second.record(REPO, good()), true);
  assert.equal(second.record(REPO, good()), false);
});

test("server: the first write of a day deletes day files older than the keep window", () => {
  const now = { t: T0 };
  const { record, ffs } = writer(now);
  const dir = "/state/acme-board/tab-opens";
  for (let d = 0; d < KEEP_DAYS + 3; d++) ffs.files.set(`${dir}/${dayFile(T0 - (d + 1) * DAY)}`, "{}\n");
  ffs.files.set(`${dir}/notes.txt`, "keep");
  record(REPO, good());
  const names = ffs.list(dir).sort();
  // Today and the KEEP_DAYS - 1 days before it stay; the older day files and none else are gone.
  assert.equal(names.filter((n) => n.endsWith(".jsonl")).length, KEEP_DAYS);
  assert.ok(names.includes(dayFile(T0)) && names.includes(dayFile(T0 - (KEEP_DAYS - 1) * DAY)) && !names.includes(dayFile(T0 - KEEP_DAYS * DAY)));
  assert.ok(names.includes("notes.txt"));
});

test("expiredDays: only day files past the window", () => {
  const names = [dayFile(T0), dayFile(T0 - 30 * DAY), "x.jsonl", "2026-12-01.json"];
  assert.deepEqual(expiredDays(names, T0), [dayFile(T0 - 30 * DAY)]);
});

function drawnOpen(tt: ReturnType<typeof createTabTimings>, clock: { t: number }, key: string, tab: string, repo: string, cached = false) {
  tt.ensure(key, tab, repo, key.split("|")[0]);
  const id = tt.currentId()!;
  if (cached) tt.markCached(id, "apm.runs.feed");
  clock.t += 100;
  tt.markReady(id);
  tt.markDrawn(id);
  return id;
}

test("client: onFinished fires once for each open that draws, with cold and first", () => {
  const clock = { t: 1000 };
  const tt = createTabTimings({ now: () => clock.t });
  const seen: ReturnType<typeof tt.snapshot> = [];
  tt.onFinished((r) => seen.push(r));
  const id = drawnOpen(tt, clock, "tasks|a/b", TAB.tasks, "a/b");
  tt.markDrawn(id);
  tt.markReady(id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cold, true);
  assert.equal(seen[0].first, "live");
  assert.equal(seen[0].mode, null);
  assert.equal(seen[0].totalMs, 100);
  // Another tab is cold too; the same tab and repository again is warm; kept data makes the first content kept.
  drawnOpen(tt, clock, "docs|a/b", TAB.docs, "a/b", true);
  tt.ensure("tasks|a/b|2", TAB.tasks, "a/b", "tasks");
  tt.markDrawn(tt.currentId()!);
  assert.deepEqual(seen.map((r) => [r.tab, r.cold, r.first]), [["Tasks", true, "live"], ["Docs", true, "kept"], ["Tasks", false, "live"]]);
  // An open that never draws sends nothing, and the agents flows carry their mode.
  tt.ensure("stats|a/b", TAB.stats, "a/b", "stats");
  assert.equal(seen.length, 3);
  tt.begin(TAB.lite, "a/b", "agents");
  tt.markDrawn(tt.currentId()!);
  assert.equal(seen[3].mode, "lite");
});

test("client: a throwing listener does not reach the board", () => {
  const clock = { t: 0 };
  const tt = createTabTimings({ now: () => clock.t });
  tt.onFinished(() => { throw new Error("boom"); });
  assert.doesNotThrow(() => drawnOpen(tt, clock, "tasks|a/b", TAB.tasks, "a/b"));
  assert.equal(tt.snapshot().length, 1);
});

test("client: each finished open is sent once; a rejected or throwing send changes nothing", async () => {
  const clock = { t: 0 };
  const tt = createTabTimings({ now: () => clock.t });
  const sent: unknown[] = [];
  const stop = logTabOpens(tt, async (input) => { sent.push(input); throw new Error("offline"); });
  const before = tt.snapshot();
  drawnOpen(tt, clock, "tasks|a/b", TAB.tasks, "a/b");
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  const { repo, record } = sent[0] as { repo: string; record: Record<string, unknown> };
  assert.equal(repo, "a/b");
  assert.deepEqual(Object.keys(record).sort(), ["cold", "first", "lastDataMs", "mode", "renderMs", "repo", "rpcs", "subs", "tab", "totalMs"]);
  assert.equal(tt.snapshot().length, 1);
  assert.notEqual(before, tt.snapshot());
  stop();
  const throwing = logTabOpens(tt, () => { throw new Error("sync"); });
  assert.doesNotThrow(() => drawnOpen(tt, clock, "docs|a/b", TAB.docs, "a/b"));
  throwing();
  drawnOpen(tt, clock, "stats|a/b", TAB.stats, "a/b");
  assert.equal(sent.length, 1);
  // What the client sends passes the server's allowlist.
  assert.ok(sanitizeTabOpen(tabOpenPayload(tt.snapshot()[0]), "a/b"));
});

test("client: the payload carries sinceEndMs for each ended RPC part, none for a cached or pending part", () => {
  const clock = { t: 1000 };
  const tt = createTabTimings({ now: () => clock.t });
  tt.ensure("tasks|a/b", TAB.tasks, "a/b", "tasks");
  const id = tt.currentId()!;
  const ok = tt.startRpc("apm.board.prs", ["tasks"]);
  tt.startRpc("apm.never", ["tasks"]);
  tt.startRpc("apm.kept", ["tasks"], true);
  const bad = tt.startRpc("apm.bad", ["tasks"]);
  clock.t += 200; ok.end();
  clock.t += 50; bad.end("error");
  tt.markReady(id);
  tt.markDrawn(id);
  clock.t += 30;
  const payload = tabOpenPayload(tt.snapshot()[0], () => clock.t);
  const byName = Object.fromEntries(payload.rpcs.map((p) => [p.name, p]));
  assert.equal((byName["apm.board.prs"] as { sinceEndMs?: number }).sinceEndMs, 80);
  assert.equal((byName["apm.bad"] as { sinceEndMs?: number }).sinceEndMs, 30);
  assert.ok(!("sinceEndMs" in byName["apm.never"]) && !("sinceEndMs" in byName["apm.kept"]));
  assert.ok(sanitizeTabOpen(payload, "a/b"));
});

test("summary: p50 and p90 per tab, cold, warm, kept and live counts, in tab order", () => {
  const rec = (tab: string, totalMs: number, cold = false, first = "live") => sanitizeTabOpen(good({ tab, totalMs, cold, first }), REPO)!;
  const records = [
    ...Array.from({ length: 10 }, (_, i) => rec("Tasks", (i + 1) * 100, i === 0, i < 3 ? "kept" : "live")),
    rec("For you", 50, true),
  ];
  const s = summarizeTabOpens(records);
  assert.equal(s.count, 11);
  assert.deepEqual(s.tabs.map((t) => t.tab), ["For you", "Tasks"]);
  assert.deepEqual(s.tabs[1], { tab: "Tasks", count: 10, p50Ms: 500, p90Ms: 900, serverP50Ms: null, serverP90Ms: null, serverOpens: 0, cold: 1, warm: 9, kept: 3, live: 7 });
  assert.deepEqual(summarizeTabOpens([]), { count: 0, tabs: [] });
});

test("summary: the server time of an open is the largest known serverMs; an open with none does not count", () => {
  const withServer = (totalMs: number, ...ms: (number | null)[]) => ({ ...sanitizeTabOpen(good({ totalMs }), REPO)!, rpcs: ms.map((serverMs) => ({ name: "apm.x", ms: 1, status: "ok" as const, serverMs })) });
  const s = summarizeTabOpens([withServer(100, 10, 30, null), withServer(200, 20), withServer(300, null), withServer(400, 50), sanitizeTabOpen(good({ totalMs: 500 }), REPO)!]);
  assert.deepEqual([s.tabs[0].serverP50Ms, s.tabs[0].serverP90Ms, s.tabs[0].serverOpens], [30, 50, 3]);
});

test("the plugin sources of the log import only client, server and shared; the shared module uses no Node built-in", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const shared = fs.readFileSync(path.join(root, "shared/tab-opens.mjs"), "utf8");
  assert.ok(!/from "node:|require\(/.test(shared));
  for (const file of ["client/tab-open-log.ts", "client/tab-timings.ts", "server/tab-opens.ts"]) {
    for (const m of fs.readFileSync(path.join(root, file), "utf8").matchAll(/from "(\.[^"]+)"/g)) {
      assert.match(m[1], /^\.\.?\/(?:\.\.\/shared\/|shared\/|client\/|server\/|[^/]+$)|^\.\.\/shared\//, `${file} imports ${m[1]}`);
    }
  }
});
