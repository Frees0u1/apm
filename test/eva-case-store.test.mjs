// The replay case store (workflow/spec/report.md, "Replay case store"): limits, expiry, cleanup of owned paths only,
// cancellation, revocation and first-split retention. Temporary homes only: no port, no socket, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { main as casesCommand } from "../scripts/eva/cases.mjs";
import { settingsPath } from "../workflow/lib/config/paths.mjs";
import { experimentDir } from "../workflow/lib/eva-gate.mjs";
import { DEFAULT_CASE_LIMITS, STORE_FILE, addCases, pruneStore, readStore, resolveLimits } from "../scripts/eva/experiments/case-store.mjs";
import { caseId, freezeCases } from "../scripts/eva/experiments/cases.mjs";
import { replayable } from "../scripts/eva/experiments/sources.mjs";
import { sampleId } from "../scripts/eva/sample.mjs";

const SLUG = "acme/gadgets";
const OTHER = "acme/other";
const PRIVACY = { home: "/Users/someone", hostname: "build-host-1" };
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-20T00:00:00Z");
const rev = (n) => String(n).repeat(40).slice(0, 40);
const R = [rev(1), rev(2), rev(3)];
const AT = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"];

function sample(file, symbol, r) {
  const rec = {
    v: "1.0", kind: "eva.sample", source: "snapshot", domain: "backend", size: "M", repository: SLUG,
    detector: { id: "doc-links", version: "0.1.0" }, class: "churn", target: { path: file, symbol }, evidence: [],
    observation: { at: AT[r], revision: R[r] }, input: { kind: "eva.snapshot", v: 1 },
  };
  rec.id = sampleId(rec);
  return rec;
}
// f is seen at revision 0 and is gone at revision 2, where g shows the detector looked at the file: one detect case and its control.
const freeze = (files = ["a.mjs"]) => freezeCases({
  repository: SLUG, environment: { node: 22 }, privacy: PRIVACY,
  samples: files.flatMap((f) => [sample(f, "f", 0), sample(f, "g", 2)]),
});

let tmp;
let env;
const grant = (slugs = [SLUG], extra = "") => fs.writeFileSync(settingsPath(env), `profiles: {default: default}\nrepos:\n${slugs.map((s) => `  ${s}:\n    experiments:\n      eva: {enabled: true, replay: true${extra}}\n`).join("")}`);
const revoke = () => fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
const dirOf = (slug = SLUG) => experimentDir({ env, slug, capability: "replay" });
const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const add = (over = {}) => addCases({ env, slug: SLUG, frozen: freeze(), now: T0, ...over });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-store-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  grant([SLUG, OTHER]);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("fixture: the freeze gives a detect case and its control", () => {
  const f = freeze();
  assert.deepEqual(f.cases.map((c) => c.expected).sort(), ["clean", "detect"]);
});

test("AC-3: the default limits are finite, and a flag takes only a positive integer that is not above its default", () => {
  for (const v of Object.values(DEFAULT_CASE_LIMITS)) assert.ok(Number.isSafeInteger(v) && v > 0);
  assert.deepEqual(resolveLimits(), { ...DEFAULT_CASE_LIMITS });
  assert.equal(resolveLimits({ maxCases: 3 }).maxCases, 3);
  for (const bad of [0, -1, 1.5, NaN, Infinity, "5", DEFAULT_CASE_LIMITS.maxCases + 1]) assert.throws(() => resolveLimits({ maxCases: bad }), /maxCases/, String(bad));
});

test("AC-2: a store holds the cases under experimentDir only, in one file with the repository", () => {
  const r = add();
  assert.equal(r.written, true);
  assert.equal(r.added, 2);
  assert.deepEqual(names(dirOf()), [STORE_FILE]);
  const rec = JSON.parse(fs.readFileSync(path.join(dirOf(), STORE_FILE), "utf8"));
  assert.equal(rec.kind, "eva.case-store");
  assert.equal(rec.repository, SLUG);
  assert.equal(readStore({ env, slug: SLUG }).length, 2);
  // Nothing else was made: no history folder, no sibling repository folder.
  assert.equal(fs.existsSync(dirOf(OTHER)), false);
  assert.deepEqual(names(path.join(env.XDG_STATE_HOME, "apm")), ["acme-gadgets"]);
  // The same freeze again changes nothing.
  assert.equal(add().written, false);
});

test("AC-3: a full store is refused and nothing is written, by count and by bytes", () => {
  add();
  const file = path.join(dirOf(), STORE_FILE);
  const before = fs.readFileSync(file, "utf8");
  const more = add({ frozen: freeze(["a.mjs", "b.mjs"]), limits: { maxCases: 3 } });
  assert.equal(more.written, false);
  assert.match(more.refused, /limit is 3/);
  const big = add({ frozen: freeze(["a.mjs", "b.mjs"]), limits: { maxBytes: 100 } });
  assert.match(big.refused, /bytes/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(names(dirOf()), [STORE_FILE]);
  // A first write that is too big leaves no file at all.
  fs.rmSync(dirOf(), { recursive: true });
  assert.match(add({ limits: { maxBytes: 100 } }).refused, /bytes/);
  assert.equal(fs.existsSync(dirOf()), false);
  // Control: the same input fits with the default limits.
  assert.equal(add().written, true);
});

test("AC-4: expiry drops an old case together with its pair, and keeps a young one", () => {
  add({ now: T0 });
  add({ frozen: freeze(["b.mjs"]), now: T0 + 60 * DAY });
  assert.equal(readStore({ env, slug: SLUG }).length, 4);
  // 100 days after the first store: the first pair is past 90 days, the second is 40 days old.
  const r = add({ frozen: freeze(["b.mjs"]), now: T0 + 100 * DAY });
  assert.equal(r.expired, 2);
  const left = readStore({ env, slug: SLUG });
  assert.equal(left.length, 2);
  const ids = new Set(left.map((e) => e.case.id));
  assert.ok(left.every((e) => ids.has(e.case.pair)), "no orphan control stays");
  // A flag can shorten the age.
  const p = pruneStore({ env, slug: SLUG, now: T0 + 100 * DAY, limits: { maxAgeDays: 30 } });
  assert.equal(p.expired, 2);
  assert.equal(p.rewritten, true);
  assert.deepEqual(readStore({ env, slug: SLUG }), []);
});

test("AC-4: when only one case of a pair is old, the pair still expires together", () => {
  add({ now: T0 });
  const file = path.join(dirOf(), STORE_FILE);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  rec.cases[0].storedAt = new Date(T0 - 200 * DAY).toISOString();
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.deepEqual(readStore({ env, slug: SLUG }).length, 2);
  assert.equal(pruneStore({ env, slug: SLUG, now: T0 }).expired, 2);
  assert.deepEqual(readStore({ env, slug: SLUG }), []);
});

test("AC-4: prune removes only expired entries and its own scratch files", () => {
  add();
  add({ frozen: freeze(["b.mjs"]) });
  add({ frozen: freeze(["c.mjs"]), slug: SLUG, now: T0 + 50 * DAY });
  const dir = dirOf();
  const sibling = dirOf(OTHER);
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, ".cases.json.deadbeef.tmp"), "other repository");
  fs.writeFileSync(path.join(dir, ".cases.json.deadbeef.tmp"), "leftover");
  for (const keep of ["notes.txt", ".cases.json.tmp", ".cases.json.deadbeeg.tmp", "cases.json.deadbeef.tmp", ".other.json.deadbeef.tmp"]) fs.writeFileSync(path.join(dir, keep), "foreign");
  fs.mkdirSync(path.join(dir, ".cases.json.cafebabe.tmp"));
  fs.symlinkSync(path.join(sibling, ".cases.json.deadbeef.tmp"), path.join(dir, ".cases.json.0badf00d.tmp"));
  const history = path.join(tmp, "repo", ".apm", "eva", "history");
  fs.mkdirSync(history, { recursive: true });
  fs.writeFileSync(path.join(history, "keep.jsonl"), "x");
  const r = pruneStore({ env, slug: SLUG, now: T0 + 100 * DAY });
  assert.deepEqual(r.scratch, [".cases.json.deadbeef.tmp"]);
  assert.equal(r.expired, 4);
  assert.deepEqual(names(dir), [".cases.json.0badf00d.tmp", ".cases.json.deadbeeg.tmp", ".cases.json.cafebabe.tmp", ".cases.json.tmp", ".other.json.deadbeef.tmp", "cases.json", "cases.json.deadbeef.tmp", "notes.txt"].sort());
  assert.equal(fs.readFileSync(path.join(sibling, ".cases.json.deadbeef.tmp"), "utf8"), "other repository", "the sibling repository folder is untouched");
  assert.equal(fs.readFileSync(path.join(history, "keep.jsonl"), "utf8"), "x");
  assert.equal(readStore({ env, slug: SLUG }).length, 2);
});

test("AC-4: a cancelled run leaves the old file and no temp file, at each step", () => {
  add();
  const dir = dirOf();
  const file = path.join(dir, STORE_FILE);
  const before = fs.readFileSync(file, "utf8");
  const frozen = freeze(["b.mjs"]);
  // Before anything: an aborted signal stops every entry point.
  const done = AbortSignal.abort("cancelled");
  assert.throws(() => addCases({ env, slug: SLUG, frozen, now: T0, signal: done }), /cancelled/);
  assert.throws(() => pruneStore({ env, slug: SLUG, now: T0, signal: done }), /cancelled/);
  assert.throws(() => readStore({ env, slug: SLUG, signal: done }), /cancelled/);
  // During the write: once while the temp file is written, once after it is flushed and before the rename.
  const steps = {
    write: (ctl) => ({ write: (fd, buf) => (ctl.abort("cancelled"), fs.writeSync(fd, buf)) }),
    fsync: (ctl) => ({ fsync: () => ctl.abort("cancelled") }),
  };
  for (const [name, make] of Object.entries(steps)) {
    const ctl = new AbortController();
    assert.throws(() => addCases({ env, slug: SLUG, frozen, now: T0, signal: ctl.signal, io: make(ctl) }), /cancelled/, name);
    assert.equal(fs.readFileSync(file, "utf8"), before, name);
    assert.deepEqual(names(dir), [STORE_FILE], `${name}: no temp file stays`);
  }
  // Control: without an abort the same call writes.
  assert.equal(addCases({ env, slug: SLUG, frozen, now: T0 }).written, true);
});

test("AC-4: a revocation during a run stops the write and the prune, and leaves nothing", () => {
  add();
  const dir = dirOf();
  const file = path.join(dir, STORE_FILE);
  const before = fs.readFileSync(file, "utf8");
  // Revoked after the temp file is flushed, before the rename.
  assert.throws(() => add({ frozen: freeze(["b.mjs"]), io: { fsync: () => revoke() } }), /refused: .*no repos/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(names(dir), [STORE_FILE]);
  // Revoked before each entry point: a no, and no file change.
  assert.throws(() => add({ frozen: freeze(["b.mjs"]) }), /refused/);
  assert.throws(() => pruneStore({ env, slug: SLUG, now: T0 + 500 * DAY }), /refused/);
  assert.throws(() => readStore({ env, slug: SLUG }), /refused/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // Revoked between the expiry check and the delete of a scratch file.
  grant();
  fs.writeFileSync(path.join(dir, ".cases.json.deadbeef.tmp"), "leftover");
  assert.equal(pruneStore({ env, slug: SLUG, now: T0 }).scratch.length, 1, "control: with the grant the scratch file goes");
  fs.writeFileSync(path.join(dir, ".cases.json.deadbeef.tmp"), "leftover");
  revoke();
  assert.throws(() => pruneStore({ env, slug: SLUG, now: T0 }), /refused/);
  assert.equal(fs.existsSync(path.join(dir, ".cases.json.deadbeef.tmp")), true);
});

test("a stored case keeps its first group and split across two freezes", () => {
  add();
  const first = readStore({ env, slug: SLUG }).map((e) => ({ id: e.case.id, group: e.case.group, split: e.case.split }));
  // A later freeze that holds the same cases with another group and split (a different holdout share).
  const later = freeze();
  const flipped = { ...later, cases: later.cases.map((c) => ({ ...c, group: "g".repeat(32), split: c.split === "train" ? "holdout" : "train" })) };
  const r = add({ frozen: flipped, now: T0 + DAY });
  assert.equal(r.added, 0);
  assert.equal(r.written, false);
  assert.deepEqual(readStore({ env, slug: SLUG }).map((e) => ({ id: e.case.id, group: e.case.group, split: e.case.split })), first);
  // Control: a case that is new takes the group and split of its own freeze.
  const more = add({ frozen: freeze(["b.mjs"]), now: T0 + DAY });
  assert.equal(more.added, 2);
});

test("a store file of another repository, or a damaged one, is refused and left as it is", () => {
  add();
  const file = path.join(dirOf(), STORE_FILE);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...rec, repository: OTHER }));
  const other = fs.readFileSync(file, "utf8");
  assert.throws(() => add(), /belongs to acme\/other/);
  assert.throws(() => pruneStore({ env, slug: SLUG, now: T0 }), /belongs to/);
  fs.writeFileSync(file, "{not json");
  assert.throws(() => add(), /damaged \(not-json\)/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");
  assert.notEqual(other, "{not json");
  // A frozen result of another repository is refused too.
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.throws(() => addCases({ env, slug: SLUG, frozen: { ...freeze(), repository: OTHER }, now: T0 }), /another repository/);
});

test("AC-3: the command refuses a bad limit flag and writes nothing", async () => {
  const run = async (argv) => {
    let err = "";
    const code = await casesCommand(argv, { env, now: T0, readInput: ({ kind }) => (kind === "history" ? [] : JSON.stringify({ collectors: [] })), out: { write() {} }, err: { write: (s) => (err += s) } });
    return { code, err };
  };
  for (const bad of ["0", "-1", "1.5", "abc", String(DEFAULT_CASE_LIMITS.maxCases + 1)]) {
    const r = await run(["--repo", SLUG, "--max-cases", bad]);
    assert.equal(r.code, 1, bad);
    assert.match(r.err, /maxCases/, bad);
  }
  assert.equal(fs.existsSync(dirOf()), false, "nothing was written");
  // Control: a valid lower value runs.
  assert.equal((await run(["--repo", SLUG, "--max-cases", "10"])).code, 0);
  assert.equal(fs.existsSync(path.join(dirOf(), STORE_FILE)), true);
});

test("a pair is stored whole: a changed control of a stored detect case adds nothing and leaves no orphan", () => {
  add({ now: T0 });
  const [first] = readStore({ env, slug: SLUG }).filter((e) => e.case.expected === "detect");
  const detect = first.case;
  const c2 = { ...readStore({ env, slug: SLUG }).find((e) => e.case.expected === "clean").case, base: rev(9) };
  c2.id = caseId(c2);
  c2.pair = detect.id;
  // The next freeze has the same detect case (same id) with a new control C2.
  const frozen = { ...freeze(), cases: [{ ...detect, pair: c2.id }, c2] };
  const r = add({ frozen, now: T0 + 60 * DAY });
  assert.equal(r.added, 0);
  assert.equal(r.written, false);
  assert.equal(readStore({ env, slug: SLUG }).length, 2);
  // Past the age of the first pair, nothing of it stays: no younger control without its detect case.
  assert.equal(add({ frozen, now: T0 + 100 * DAY }).added, 2, "the pair is new once the old one expired");
  const left = readStore({ env, slug: SLUG });
  const ids = new Set(left.map((e) => e.case.id));
  assert.ok(left.every((e) => ids.has(e.case.pair)));
  // An orphan that is already in a file is dropped by the next prune.
  const file = path.join(dirOf(), STORE_FILE);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  rec.cases.pop();
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.equal(pruneStore({ env, slug: SLUG, now: T0 + 100 * DAY }).expired, 1);
  assert.deepEqual(readStore({ env, slug: SLUG }), []);
});

// One test for each kind of bad input, so that each one shows its own failure.
const BAD_FREEZES = {
  "a case that fails validation": ([d, c]) => [{ ...d, base: "not-a-sha" }, c],
  "a case of another repository": ([d, c]) => [{ ...d, repository: OTHER }, c],
  "a case whose pair is not in the freeze": ([d]) => [d],
  "a case whose partner does not point back": ([d, c]) => [d, { ...c, pair: "zz-other" }],
};
for (const [name, make] of Object.entries(BAD_FREEZES)) {
  test(`an incoming freeze with ${name} is refused before any write, and the stored cases stay readable`, () => {
    add();
    const file = path.join(dirOf(), STORE_FILE);
    const before = fs.readFileSync(file, "utf8");
    const good = freeze(["b.mjs"]);
    assert.throws(() => add({ frozen: { ...good, cases: make(good.cases) } }), /refused/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(names(dirOf()), [STORE_FILE]);
    assert.equal(readStore({ env, slug: SLUG }).length, 2);
    // Control: the good freeze is added.
    assert.equal(add({ frozen: good }).added, 2);
  });
}

test("AC-4 (#2944): a stored case of a detector that replay cannot run stays after a new add, and replay still reports it unreplayable", () => {
  const old = freezeCases({
    repository: SLUG, environment: { node: 22 }, privacy: PRIVACY, canReplay: () => null,
    samples: [sample("old.mjs", "f", 0), sample("old.mjs", "g", 2)].map((s) => {
      const r = { ...s, detector: { id: "review-outcomes", version: "0.1.0" } };
      r.id = sampleId(r);
      return r;
    }),
  });
  assert.equal(old.cases.length, 2);
  assert.equal(add({ frozen: old }).added, 2);
  assert.equal(add({ frozen: freeze(["a.mjs"]) }).added, 2);
  const stored = readStore({ env, slug: SLUG });
  assert.equal(stored.length, 4);
  const kept = stored.map((e) => e.case).filter((c) => c.environment.detector.id === "review-outcomes");
  assert.equal(kept.length, 2);
  for (const c of kept) assert.equal(replayable({ detector: c.environment.detector.id, input: c.input.kind, class: c.class }), "detector-not-replayable");
});
