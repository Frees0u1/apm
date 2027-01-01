// The intake intent journal (workflow/spec/report.md, "Intake journal"): intent before create, reconciliation by key,
// pause on doubt, recheck before each attempt, gate before every read and write. Temporary homes and fakes only:
// no port, no socket, no network, no gh.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { ignore } from "../shared/ignore.mjs";
import { settingsPath } from "../workflow/lib/config/paths.mjs";
import { experimentDir } from "../workflow/lib/eva-gate.mjs";
import { checkIntake } from "../scripts/eva/experiments/intake.mjs";
import { DEFAULT_MAX_ATTEMPTS, JOURNAL_FILE, JOURNAL_KIND, JOURNAL_VERSION, MAX_ATTEMPTS_LIMIT, PAUSE_FILE, PAUSE_KIND, SIMULATED_FILE, SIMULATED_KIND, createSimulatedPublisher, issueDraft, journalLineage, journalOpenWork, publishProposal, readJournal, readPause } from "../scripts/eva/experiments/intake-journal.mjs";
import { createFakePublisher } from "./eva-intake-fake-publisher.mjs";

const SLUG = "acme/gadgets";
const OTHER = "acme/other";
const REV = "a".repeat(40);
const NOW = Date.parse("2027-01-10T00:00:00.000Z");
const HOUR = 3_600_000;
const at = (ms) => new Date(ms).toISOString();

const proposal = (key, over = {}) => ({
  key, detector: "doc-links", class: "missing-local-target", kind: "repair", target: { path: "docs/a.md", symbol: null }, revision: REV, affected: 0,
  issues: [], evidence: { issues: [], prs: [], runs: [], other: [] }, fingerprint: `f-${key}`, hypothesis: "h", acceptance: "a", risk: "risk-low", rollback: "revert-change", ...over,
});
const rows = () => [
  { id: "d1", pair: "d2", split: "holdout", detector: "doc-links", class: "missing-local-target", outcome: "detected" },
  { id: "d2", pair: "d1", split: "holdout", detector: "doc-links", class: "unknown", outcome: "cleanPass" },
];
const replay = { v: 1, kind: "eva.replay", repository: SLUG, at: at(NOW - HOUR), attempts: 2, stopped: null, limit: null, cases: rows(), quarantine: [], counts: {} };
const inputFor = (...ps) => ({
  repository: SLUG, proposals: { v: 2, kind: "eva.proposals", repository: SLUG, proposals: ps }, replay, cases: [{ storedAt: at(NOW - 2 * HOUR) }],
  currentRevision: REV, now: NOW, lineage: [], openWork: [], decisions: [],
});

let tmp;
let env;
const grant = (slugs = [SLUG], cap = "issueIntake: true") => fs.writeFileSync(settingsPath(env), `profiles: {default: default}\nrepos:\n${slugs.map((s) => `  ${s}:\n    experiments:\n      eva: {enabled: true, ${cap}}\n`).join("")}`);
const revoke = () => fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
const dirOf = () => experimentDir({ env, slug: SLUG, capability: "issueIntake" });
const names = () => (fs.existsSync(dirOf()) ? fs.readdirSync(dirOf()).sort() : []);
const run = (p, publisher, over = {}) => publishProposal({ env, slug: SLUG, proposal: p, publisher, recheck: async () => inputFor(p), clock: () => NOW, ...over });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-journal-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  grant([SLUG, OTHER]);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("AC-1: the intent is on disk, with the key, before create runs; no temp file stays", async () => {
  const p = proposal("k1");
  let seen;
  const pub = createFakePublisher({
    onCreate: () => {
      seen = JSON.parse(fs.readFileSync(path.join(dirOf(), JOURNAL_FILE), "utf8"));
    },
  });
  const r = await run(p, pub);
  assert.equal(r.status, "published");
  assert.equal(seen.entries[0].key, "k1");
  assert.equal(seen.entries[0].state, "intent");
  assert.equal(seen.entries[0].attempts, 1);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].state, "published");
  assert.deepEqual(names(), [JOURNAL_FILE]);
});

test("AC-1: a revocation just before the rename of the intent leaves no journal and no create call", async () => {
  const pub = createFakePublisher();
  // The fsync of the temp file comes just before the rename: the grant goes away there.
  await assert.rejects(() => run(proposal("k1"), pub, { io: { fsync: () => revoke() } }), /refused/);
  assert.equal(pub.calls.create, 0);
  grant();
  assert.deepEqual(names(), []);
});

test("AC-2: a timeout is followed by findByKey, and a later retry creates the issue once", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({ create: ["timeout"] });
  const r = await run(p, pub);
  assert.equal(r.status, "published");
  assert.equal(pub.count("k1"), 1);
  assert.equal(pub.calls.find, 1);
  assert.equal(pub.calls.create, 2);
});

test("AC-2: a lost reply is reconciled, and no second create call happens", async () => {
  const pub = createFakePublisher({ create: ["lost-reply"] });
  const r = await run(proposal("k1"), pub);
  assert.equal(r.status, "published");
  assert.equal(pub.calls.create, 1);
  assert.equal(pub.count("k1"), 1);
});

test("AC-2, AC-5: a crash after the intent is reconciled first by the next run", async () => {
  const p = proposal("k1");
  const ctl = new AbortController();
  const pub = createFakePublisher({ create: ["crash-landed"], onCrash: () => ctl.abort(new Error("crash")) });
  await assert.rejects(() => run(p, pub, { signal: ctl.signal }), /crash/);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].state, "intent");
  const r = await run(p, pub);
  assert.equal(r.status, "published");
  assert.equal(pub.count("k1"), 1);
  assert.equal(pub.calls.create, 1);
});

test("AC-5: a crash before the issue lands gets one more create after the next run finds nothing", async () => {
  const p = proposal("k1");
  const ctl = new AbortController();
  const pub = createFakePublisher({ create: ["crash"], onCrash: () => ctl.abort(new Error("crash")) });
  await assert.rejects(() => run(p, pub, { signal: ctl.signal }), /crash/);
  const r = await run(p, pub);
  assert.equal(r.status, "published");
  assert.equal(pub.count("k1"), 1);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].attempts, 2);
});

test("AC-2: a published key is returned again with no publisher call", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher();
  await run(p, pub);
  const again = await run(p, pub);
  assert.equal(again.reused, true);
  assert.equal(pub.calls.create + pub.calls.find, 1);
});

test("AC-3: findByKey failing after a timeout pauses; a paused run makes no call and no write until the file is removed", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({ create: ["timeout"], find: ["fail"] });
  const r = await run(p, pub);
  assert.equal(r.status, "paused");
  assert.equal(readPause({ env, slug: SLUG }).key, "k1");
  const before = fs.readFileSync(path.join(dirOf(), JOURNAL_FILE), "utf8");
  const calls = { ...pub.calls };
  const again = await run(p, pub);
  assert.equal(again.status, "paused");
  assert.deepEqual(pub.calls, calls);
  assert.equal(fs.readFileSync(path.join(dirOf(), JOURNAL_FILE), "utf8"), before);
  fs.rmSync(path.join(dirOf(), PAUSE_FILE));
  const after = await run(p, pub);
  assert.equal(after.status, "published");
  assert.equal(pub.calls.find, calls.find + 1);
  assert.equal(pub.count("k1"), 1);
});

test("AC-3: when no attempt is left and the issue is not found, the run pauses", async () => {
  const pub = createFakePublisher({ create: ["timeout", "timeout"] });
  const r = await run(proposal("k1"), pub, { maxAttempts: 2 });
  assert.equal(r.status, "paused");
  assert.equal(pub.calls.create, 2);
  assert.equal(pub.count("k1"), 0);
  assert.ok(fs.existsSync(path.join(dirOf(), PAUSE_FILE)));
});

test("AC-3: a clear pause with a failing lookup pauses again", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({ create: ["timeout"], find: ["fail", "fail"] });
  await run(p, pub);
  fs.rmSync(path.join(dirOf(), PAUSE_FILE));
  const r = await run(p, pub);
  assert.equal(r.status, "paused");
  assert.equal(pub.calls.create, 1);
});

test("clearing a pause gives a new set of attempts: the next run makes one more create", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({ create: ["timeout", "timeout"] });
  assert.equal((await run(p, pub, { maxAttempts: 2 })).status, "paused");
  fs.rmSync(path.join(dirOf(), PAUSE_FILE));
  const r = await run(p, pub, { maxAttempts: 2 });
  assert.equal(r.status, "published");
  assert.equal(pub.calls.create, 3);
  assert.equal(pub.count("k1"), 1);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].attempts, 1);
});

test("a crash on the last allowed attempt also gets a new set of attempts, after findByKey finds nothing", async () => {
  const p = proposal("k1");
  const ctl = new AbortController();
  const pub = createFakePublisher({ create: ["timeout", "crash"], onCrash: () => ctl.abort(new Error("crash")) });
  await assert.rejects(() => run(p, pub, { signal: ctl.signal, maxAttempts: 2 }), /crash/);
  assert.equal(fs.existsSync(path.join(dirOf(), PAUSE_FILE)), false);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].attempts, 2);
  const r = await run(p, pub, { maxAttempts: 2 });
  assert.equal(r.status, "published");
  assert.equal(pub.count("k1"), 1);
  assert.equal(pub.calls.create, 3);
});

test("AC-7: an intent whose create landed before a crash still counts for capacity", async () => {
  const ctl = new AbortController();
  const pub = createFakePublisher({ create: ["crash-landed"], onCrash: () => ctl.abort(new Error("crash")) });
  await assert.rejects(() => run(proposal("k1"), pub, { signal: ctl.signal }), /crash/);
  assert.deepEqual(journalOpenWork(readJournal({ env, slug: SLUG })), [{ key: "k1", priority: "P3", origin: "generated" }]);
  assert.equal((await run(proposal("k2"), pub)).status, "published");
  const r = await run(proposal("k3"), pub);
  assert.deepEqual([r.status, r.reason], ["ineligible", "capacity"]);
  assert.equal(pub.issues.length, 2);
  // The key that the run publishes does not count against itself.
  assert.equal(journalOpenWork(readJournal({ env, slug: SLUG }), { except: "k1" }).length, 1);
});

test("contract control: a publisher whose rejected create lands after findByKey answered null gets two issues", async () => {
  // The spec requires findByKey to see every issue that create made, and a rejected create never to land later.
  // This broken publisher shows the AC-5 assertion fails when the contract is broken, so the matrix is not vacuous.
  const pub = createFakePublisher({ create: ["late-land"] });
  await run(proposal("k1"), pub);
  assert.equal(pub.count("k1"), 2);
});

test("a revocation while create runs stops the run before findByKey is called", async () => {
  const pub = createFakePublisher({ create: ["timeout"], onCreate: () => revoke() });
  await assert.rejects(() => run(proposal("k1"), pub), /refused/);
  assert.equal(pub.calls.find, 0);
  grant();
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].state, "intent");
});

test("an unreadable findByKey answer is uncertain: the run pauses and makes no second create", async () => {
  const pub = createFakePublisher({ create: ["timeout"] });
  const find = pub.findByKey;
  pub.findByKey = async (k) => ((await find(k)) ?? {});
  const r = await run(proposal("k1"), pub);
  assert.equal(r.status, "paused");
  assert.match(r.reason, /unreadable/);
  assert.equal(pub.calls.create, 1);
});

test("maxAttempts is an integer from 1 to 3", async () => {
  for (const bad of [0, 4, 1.5, "2"]) await assert.rejects(() => run(proposal("k1"), createFakePublisher(), { maxAttempts: bad }), /maxAttempts/);
});

test("AC-4: a revocation between a timeout and the retry stops the retry; the intent stays", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({
    create: ["timeout"],
    onCreate: () => {},
  });
  // The recheck runs before each attempt. It revokes the grant on its second call.
  let n = 0;
  const recheck = async () => {
    if (++n === 2) revoke();
    return inputFor(p);
  };
  await assert.rejects(() => run(p, pub, { recheck }), /refused/);
  assert.equal(pub.calls.create, 1);
  grant();
  const j = readJournal({ env, slug: SLUG });
  assert.equal(j.entries[0].state, "intent");
  assert.equal(j.entries[0].key, "k1");
});

test("AC-4: eligibility is checked again before the retry, and a lost eligibility stops it with no publisher create", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher({ create: ["timeout"] });
  let n = 0;
  const recheck = async () => (++n === 1 ? inputFor(p) : { ...inputFor(p), currentRevision: "b".repeat(40) });
  const r = await run(p, pub, { recheck });
  assert.deepEqual([r.status, r.reason], ["ineligible", "stale"]);
  assert.equal(pub.calls.create, 1);
  assert.equal(readJournal({ env, slug: SLUG }).entries[0].state, "intent");
});

test("AC-4: a run that is not eligible makes no journal write and no create call", async () => {
  const p = proposal("k1");
  const pub = createFakePublisher();
  const r = await run(p, pub, { recheck: async () => ({ ...inputFor(p), replay: null }) });
  assert.equal(r.status, "ineligible");
  assert.equal(pub.calls.create, 0);
  assert.deepEqual(names(), []);
});

test("AC-7: published issues count for capacity, and a proposal derived from one is rejected as eva-derived", async () => {
  const a = proposal("k1");
  const b = proposal("k2");
  const c = proposal("k3");
  const pub = createFakePublisher();
  await run(a, pub);
  await run(b, pub);
  const journal = readJournal({ env, slug: SLUG });
  assert.deepEqual(journalOpenWork(journal), [{ key: "k1", priority: "P3", origin: "generated" }, { key: "k2", priority: "P3", origin: "generated" }]);
  // The caller's own open-work list lags: it holds nothing. The journal still fills both slots.
  const r = await run(c, pub);
  assert.deepEqual([r.status, r.reason], ["ineligible", "capacity"]);
  const lineage = journalLineage(journal);
  assert.deepEqual(lineage.map((l) => [l.id, l.origin]), [["issue-1", "eva"], ["issue-2", "eva"]]);
  const derived = proposal("k9", { evidence: { issues: ["issue-1"], prs: [], runs: [], other: [] } });
  const out = checkIntake({ ...inputFor(derived), lineage });
  assert.equal(out.rejections[0].reason, "eva-derived");
  const open = checkIntake({ ...inputFor(proposal("k7")), openWork: journalOpenWork(journal) });
  assert.equal(open.eligible.length, 0);
  assert.equal(open.rejections[0].reason, "capacity");
});

test("AC-5: no fault mix creates two issues for one key", async () => {
  const creates = ["ok", "timeout", "lost-reply", "crash", "crash-landed"];
  const finds = ["ok", "fail"];
  for (const c1 of creates) {
    for (const c2 of creates) {
      for (const f1 of finds) {
        for (const f2 of finds) {
          fs.rmSync(dirOf(), { recursive: true, force: true });
          const p = proposal("k1");
          const ctl = new AbortController();
          const pub = createFakePublisher({ create: [c1, c2], find: [f1, f2], onCrash: () => ctl.abort(new Error("crash")) });
          for (let i = 0; i < 4; i++) {
            if (fs.existsSync(path.join(dirOf(), PAUSE_FILE)) && i % 2) fs.rmSync(path.join(dirOf(), PAUSE_FILE));
            try {
              await run(p, pub, { signal: ctl.signal.aborted ? undefined : ctl.signal });
            } catch (e) {
              ignore("a crash or a refusal ends this run, and the next pass is the restart", e);
            }
          }
          assert.ok(pub.count("k1") <= 1, `${c1}/${c2}/${f1}/${f2}`);
        }
      }
    }
  }
});

test("AC-6: with no grant, or the grant of another repository or capability, each function throws and the folder stays absent", async () => {
  const pub = createFakePublisher();
  const sim = () => createSimulatedPublisher({ env, slug: SLUG });
  const cases = {
    none: revoke,
    "other repository": () => grant([OTHER]),
    "other capability": () => grant([SLUG], "replay: true"),
  };
  for (const [name, set] of Object.entries(cases)) {
    set();
    const dir = path.join(tmp, "state");
    const calls = [
      () => readJournal({ env, slug: SLUG }),
      () => readPause({ env, slug: SLUG }),
      () => run(proposal("k1"), pub),
      () => sim().findByKey("k1"),
      () => sim().create(issueDraft(proposal("k1"))),
    ];
    for (const call of calls) await assert.rejects(async () => call(), /refused/, name);
    assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length > 0, false, name);
  }
  assert.equal(pub.calls.create + pub.calls.find, 0);
});

test("a journal of another repository, or a damaged journal, is refused and left as it is", () => {
  fs.mkdirSync(dirOf(), { recursive: true });
  const file = path.join(dirOf(), JOURNAL_FILE);
  fs.writeFileSync(file, JSON.stringify({ v: 1, kind: "eva.intake-journal", repository: OTHER, entries: [] }));
  assert.throws(() => readJournal({ env, slug: SLUG }), /belongs to acme\/other/);
  fs.writeFileSync(file, "{nope");
  assert.throws(() => readJournal({ env, slug: SLUG }), /damaged/);
  assert.equal(fs.readFileSync(file, "utf8"), "{nope");
});

test("AC-8: the simulated publisher keeps its issues under experimentDir and finds them after a restart", async () => {
  const p = proposal("k1");
  const first = createSimulatedPublisher({ env, slug: SLUG });
  const r = await run(p, first, { create: undefined });
  assert.equal(r.issue, 1);
  assert.deepEqual(names().sort(), [JOURNAL_FILE, SIMULATED_FILE]);
  const restarted = createSimulatedPublisher({ env, slug: SLUG });
  assert.deepEqual(await restarted.findByKey("k1"), { issue: 1 });
  assert.equal(await restarted.findByKey("zz"), null);
  assert.deepEqual(await restarted.create(issueDraft(proposal("k2"))), { issue: 2 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirOf(), SIMULATED_FILE), "utf8")).issues.length, 2);
});

test("AC-8: the simulated publisher calls no network and no gh", () => {
  const text = fs.readFileSync(new URL("../scripts/eva/experiments/intake-journal.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(text, /from "node:(http|https|net|child_process|dns|tls)"|\bfetch\(|\bspawn|\bexec/);
});

test("the files carry their version and kind, and the attempt limits are as the spec says", async () => {
  const pub = createSimulatedPublisher({ env, slug: SLUG });
  await run(proposal("k1"), pub);
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dirOf(), f), "utf8"));
  assert.deepEqual([read(JOURNAL_FILE).v, read(JOURNAL_FILE).kind], [JOURNAL_VERSION, JOURNAL_KIND]);
  assert.deepEqual([read(SIMULATED_FILE).v, read(SIMULATED_FILE).kind], [JOURNAL_VERSION, SIMULATED_KIND]);
  await run(proposal("k2"), createFakePublisher({ create: ["timeout"], find: ["fail"] }));
  assert.deepEqual([read(PAUSE_FILE).v, read(PAUSE_FILE).kind], [JOURNAL_VERSION, PAUSE_KIND]);
  assert.deepEqual([DEFAULT_MAX_ATTEMPTS, MAX_ATTEMPTS_LIMIT], [2, 3]);
});

test("issueDraft is pure and asks for a regression test", () => {
  const d = issueDraft(proposal("k1"));
  assert.deepEqual([d.key, d.priority, d.origin], ["k1", "P3", "eva"]);
  assert.match(d.body, /regression test/);
});

test("channel: the live channel uses its own journal and pause files, and the simulated files are not read or written", async () => {
  grant();
  const p = proposal("k1");
  const r = await run(p, createFakePublisher({}), { channel: "live" });
  assert.equal(r.status, "published");
  assert.deepEqual(names(), ["live-journal.json"]);
  assert.equal(readJournal({ env, slug: SLUG, channel: "live" }).entries.length, 1);
  assert.equal(readJournal({ env, slug: SLUG }).entries.length, 0, "the simulated journal stays empty");
  const paused = await run(proposal("k2"), createFakePublisher({ create: ["timeout"], find: ["fail"] }), { channel: "live", maxAttempts: 1 });
  assert.equal(paused.status, "paused");
  assert.deepEqual(names(), ["live-journal.json", "live-paused.json"]);
  assert.equal(readPause({ env, slug: SLUG }), null);
  assert.equal(readPause({ env, slug: SLUG, channel: "live" }).key, "k2");
  assert.throws(() => readJournal({ env, slug: SLUG, channel: "other" }), /"simulated" or "live"/);
});

test("since: a lookup after an intent passes the intent time less one hour to findByKey", async () => {
  grant();
  const seen = [];
  const inner = createFakePublisher({ create: ["timeout"] });
  const pub = { create: inner.create, findByKey: (key, o) => (seen.push(o.since), inner.findByKey(key, o)) };
  const r = await run(proposal("k1"), pub);
  assert.equal(r.status, "published");
  assert.deepEqual(seen, [at(NOW - HOUR)]);
});
