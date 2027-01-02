// The eva:intake command (workflow/spec/report.md, "Intake command"): gate, limits, the day ledger, the supervisor mode, the run
// lock, SIGINT and revocation, prune and restart reconciliation. Temporary homes and injected effects only: no real time, no
// process, no port, no network, no gh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { handleSignals, main, readLabels } from "../scripts/eva/intake.mjs";
import { DEFAULT_INTAKE_LIMITS, readLedger, resolveLimits } from "../scripts/eva/experiments/intake-limits.mjs";
import { settingsPath, stateDirOf } from "../workflow/lib/config/paths.mjs";
import { experimentDir } from "../workflow/lib/eva-gate.mjs";
import { fakeGh } from "./eva-intake-gh-helper.mjs";

const SLUG = "acme/gadgets";
const OTHER = "acme/other";
const REV = "a".repeat(40);
const NOW = Date.parse("2027-01-10T12:00:00.000Z");
const DAY_MS = 86_400_000;
const HOUR = 3_600_000;
const at = (ms) => new Date(ms).toISOString();
let tmp;
let env;

const settings = (caps) => `profiles: {default: default}\nrepos:\n  ${SLUG}:\n    experiments:\n      eva: {enabled: true, ${caps}}\n`;
const grant = () => fs.writeFileSync(settingsPath(env), settings("issueIntake: true, replay: true"));
const revoke = () => fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
const intakeDir = () => experimentDir({ env, slug: SLUG, capability: "issueIntake" });
const replayDir = () => experimentDir({ env, slug: SLUG, capability: "replay" });
const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
const readIntake = (f) => JSON.parse(fs.readFileSync(path.join(intakeDir(), f), "utf8"));
const setMode = (mode) => {
  const dir = stateDirOf(SLUG, env);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "supervisor-mode.json"), `${JSON.stringify({ mode, by: "test", at: at(NOW) })}\n`);
};

const proposal = (key) => ({
  key, detector: "doc-links", class: "missing-local-target", kind: "repair", target: { path: "docs/a.md", symbol: null }, revision: REV, affected: 0,
  issues: [], evidence: { issues: [], prs: [], runs: [], other: [] }, fingerprint: `f-${key}`, hypothesis: "h", acceptance: "a", risk: "risk-low", rollback: "revert-change",
});
const rows = () => [
  { id: "d1", pair: "d2", split: "holdout", detector: "doc-links", class: "missing-local-target", outcome: "detected" },
  { id: "d2", pair: "d1", split: "holdout", detector: "doc-links", class: "unknown", outcome: "cleanPass" },
];

// The Phase 1 report, the replay result and the empty case store of the granted repository.
function writeInputs(keys = ["k1", "k2"]) {
  const report = { collectors: [{ id: "proposals", result: { v: 2, kind: "eva.proposals", repository: SLUG, proposals: keys.map(proposal) } }] };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify(report));
  fs.mkdirSync(replayDir(), { recursive: true });
  fs.writeFileSync(path.join(replayDir(), "replay.json"), `${JSON.stringify({ v: 1, kind: "eva.replay", repository: SLUG, at: at(NOW - HOUR), attempts: 2, stopped: null, limit: null, cases: rows(), quarantine: [], counts: {} })}\n`);
  fs.writeFileSync(path.join(replayDir(), "cases.json"), `${JSON.stringify({ v: 1, kind: "eva.case-store", repository: SLUG, cases: [] })}\n`);
}

const realLoad = async () => {
  const [journal, limits, store, replay, check, mode] = await Promise.all([
    import("../scripts/eva/experiments/intake-journal.mjs"),
    import("../scripts/eva/experiments/intake-limits.mjs"),
    import("../scripts/eva/experiments/case-store.mjs"),
    import("../scripts/eva/experiments/replay.mjs"),
    import("../scripts/eva/experiments/intake.mjs"),
    import("../workflow/lib/supervisor-mode.mjs"),
  ]);
  return { journal, limits, store, replay, check, mode };
};

// Runs the command with fake effects. `over` replaces any of them. The sleeps are recorded and take no time.
async function cmd(argv, over = {}) {
  const calls = { load: 0, read: [], sleeps: [], revisions: 0, out: "", err: "" };
  const code = await main(["--repo", SLUG, "--report", path.join(tmp, "report.json"), ...argv], {
    env,
    clock: () => NOW,
    sleep: async (ms) => void calls.sleeps.push(ms),
    cwd: tmp,
    revision: () => (calls.revisions++, REV),
    readFile: (f) => (calls.read.push(f), fs.readFileSync(f, "utf8")),
    load: async () => {
      calls.load++;
      return realLoad();
    },
    out: { write: (s) => (calls.out += s) },
    err: { write: (s) => (calls.err += s) },
    ...over,
  });
  return { code, ...calls };
}

const fast = ["--min-interval-ms", "1"];
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-intake-cmd-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  grant();
  writeInputs();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("AC-3: resolveLimits takes the defaults, lets a flag lower a limit and refuses a raise, zero and a non-number", () => {
  assert.deepEqual(resolveLimits({}), DEFAULT_INTAKE_LIMITS);
  assert.deepEqual(resolveLimits({ maxPerInvocation: 1, maxPerDay: 1, minIntervalMs: 5, maxAttempts: 1 }), { maxPerInvocation: 1, maxPerDay: 1, minIntervalMs: 5, maxAttempts: 1 });
  for (const [key, max] of Object.entries(DEFAULT_INTAKE_LIMITS)) {
    assert.throws(() => resolveLimits({ [key]: max + 1 }), /must not be above/, key);
    assert.throws(() => resolveLimits({ [key]: 0 }), /positive integer/, key);
    assert.throws(() => resolveLimits({ [key]: NaN }), /positive integer/, key);
    assert.throws(() => resolveLimits({ [key]: 1.5 }), /positive integer/, key);
    assert.equal(resolveLimits({ [key]: max })[key], max, `control: the default itself is allowed (${key})`);
  }
});

test("AC-3: a flag that raises a limit, or is not a positive integer, is refused before the lock, the ledger and any write", async () => {
  for (const argv of [["--max-issues", "3"], ["--max-issues-per-day", "3"], ["--min-interval-ms", "60001"], ["--max-attempts", "3"], ["--max-issues", "0"], ["--max-issues", "1.5"], ["--max-issues", "x"], ["--max-issues", "-1"]]) {
    const r = await cmd(argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /eva:intake stopped: .*(positive integer|must not be above)/, argv.join(" "));
    assert.deepEqual(names(intakeDir()), [], `${argv.join(" ")}: nothing written`);
  }
  assert.equal((await cmd(["--max-issues", "2"])).code, 0, "control: the default value is allowed");
});

test("AC-2: with no intake grant, no replay grant, or another repository, it reads nothing, loads nothing and makes no file, also for --prune-only", async () => {
  const cases = { "no settings": () => fs.rmSync(settingsPath(env)), "no replay grant": () => fs.writeFileSync(settingsPath(env), settings("issueIntake: true")), "no intake grant": () => fs.writeFileSync(settingsPath(env), settings("replay: true")), "another repository": () => fs.writeFileSync(settingsPath(env), settings("issueIntake: true, replay: true").replace(SLUG, OTHER)) };
  const before = names(tmp);
  for (const [name, setup] of Object.entries(cases)) {
    setup();
    for (const argv of [[], ["--prune-only"]]) {
      const r = await cmd(argv);
      assert.equal(r.code, 1, name);
      assert.match(r.err, /eva:intake is off:/, name);
      assert.deepEqual(r.read, [], `${name}: no input read`);
      assert.equal(r.load, 0, `${name}: no experiment module loaded`);
    }
    assert.deepEqual(names(tmp), before, `${name}: no file made`);
  }
  // A missing --repo does no I/O either.
  assert.equal(await main([], { env, err: { write() {} } }), 1);
  // Control: with both grants the same command reads, loads and writes.
  grant();
  const ok = await cmd(fast);
  assert.equal(ok.code, 0, ok.err);
  assert.ok(ok.read.length > 0 && ok.load === 1);
  assert.ok(names(intakeDir()).includes("journal.json"));
});

test("AC-3: --max-issues stops after that many publications, and the default of 2 publishes both (control)", async () => {
  const one = await cmd([...fast, "--max-issues", "1"]);
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /published 1 simulated issue\(s\).*stopped: maxPerInvocation/);
  assert.equal(readIntake("simulated.json").issues.length, 1);
  fs.rmSync(intakeDir(), { recursive: true });
  const two = await cmd(fast);
  assert.match(two.out, /published 2 simulated issue\(s\).*stopped: no/);
  assert.equal(readIntake("simulated.json").issues.length, 2);
});

test("AC-3: the day ledger stops a second run of the same UTC day and starts again on the next day", async () => {
  const first = await cmd([...fast, "--max-issues-per-day", "1"]);
  assert.match(first.out, /published 1 simulated issue\(s\).*stopped: maxPerDay/);
  assert.equal(readLedger({ env, slug: SLUG, clock: () => NOW }).published, 1);
  const again = await cmd([...fast, "--max-issues-per-day", "1"]);
  assert.match(again.out, /published 0 simulated issue\(s\).*stopped: maxPerDay/);
  assert.equal(readIntake("simulated.json").issues.length, 1);
  const next = await cmd([...fast, "--max-issues-per-day", "1"], { clock: () => NOW + DAY_MS });
  assert.match(next.out, /published 1 simulated issue\(s\)/);
  assert.equal(readIntake("simulated.json").issues.length, 2);
  assert.deepEqual(readIntake("quota.json"), { v: 1, kind: "eva.intake-quota", repository: SLUG, day: "2027-01-11", published: 1 });
});

test("AC-3: the ledger counts a slot before create runs, and a damaged or foreign ledger refuses the run and stays", async () => {
  const seen = [];
  const r = await cmd([...fast, "--max-issues", "1"], {
    load: async () => {
      const mods = await realLoad();
      // Wraps the simulated publisher to read the ledger at the moment create is called.
      const journal = {
        ...mods.journal,
        createSimulatedPublisher: (a) => {
          const p = mods.journal.createSimulatedPublisher(a);
          return { ...p, create: (draft, o) => (seen.push(fs.existsSync(path.join(intakeDir(), "quota.json")) ? readIntake("quota.json").published : 0), p.create(draft, o)) };
        },
      };
      return { ...mods, journal };
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen, [1], "the slot was in the ledger before create");
  const ledger = path.join(intakeDir(), "quota.json");
  for (const text of ["{not json", JSON.stringify({ v: 1, kind: "eva.intake-quota", repository: OTHER, day: "2027-01-10", published: 0 })]) {
    fs.writeFileSync(ledger, text);
    fs.rmSync(path.join(intakeDir(), "journal.json"), { force: true });
    const bad = await cmd(fast);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /quota\.json/);
    assert.equal(fs.readFileSync(ledger, "utf8"), text, "the file stays as it is");
    assert.equal(fs.existsSync(path.join(intakeDir(), "intake.lock")), false, "the lock is released");
  }
});

test("AC-3: the command waits the minimum interval between two publications and not before the first", async () => {
  const r = await cmd(["--min-interval-ms", "5000"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.sleeps, [5000]);
  assert.equal(readIntake("simulated.json").issues.length, 2);
});

test("AC-4: idle refuses before the lock, and copilot, autopilot and an unset mode publish", async () => {
  setMode("idle");
  const idle = await cmd(fast);
  assert.equal(idle.code, 1);
  assert.match(idle.err, /supervisor mode is idle/);
  assert.deepEqual(names(intakeDir()), [], "no lock, no ledger, no journal");
  for (const mode of ["copilot", "autopilot", null]) {
    fs.rmSync(intakeDir(), { recursive: true, force: true });
    if (mode) setMode(mode);
    else fs.rmSync(path.join(stateDirOf(SLUG, env), "supervisor-mode.json"));
    const r = await cmd(fast);
    assert.equal(r.code, 0, `${mode}: ${r.err}`);
    assert.equal(readIntake("simulated.json").issues.length, 2, String(mode));
  }
});

test("AC-4: a mode that changes to idle between two proposals stops the run with no further write", async () => {
  const r = await cmd(["--min-interval-ms", "5000"], { sleep: async () => setMode("idle") });
  assert.equal(r.code, 1);
  assert.match(r.err, /supervisor mode is idle/);
  const journal = readIntake("journal.json").entries;
  assert.deepEqual(journal.map((e) => [e.key, e.state]), [["k1", "published"]]);
  assert.equal(readIntake("simulated.json").issues.length, 1);
  assert.equal(fs.existsSync(path.join(intakeDir(), "intake.lock")), false);
  assert.equal(fs.existsSync(path.join(intakeDir(), "paused.json")), false, "an idle stop is no pause");
});

test("AC-4: a mode that changes to idle just before create stops the run, keeps the intent and makes no issue", async () => {
  let reads = 0;
  // The report is read at the start and again by recheck before each attempt. Idle comes after the recheck of the first key.
  const r = await cmd(fast, {
    readFile: (f) => {
      if (f.endsWith("report.json") && ++reads === 2) setMode("idle");
      return fs.readFileSync(f, "utf8");
    },
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /supervisor mode is idle/);
  assert.deepEqual(readIntake("journal.json").entries.map((e) => [e.key, e.state]), [["k1", "intent"]]);
  assert.equal(fs.existsSync(path.join(intakeDir(), "simulated.json")), false, "no issue was made");
  assert.equal(fs.existsSync(path.join(intakeDir(), "paused.json")), false);
  // The next run, in copilot, reconciles the intent and publishes once.
  setMode("copilot");
  const next = await cmd(fast);
  assert.equal(next.code, 0, next.err);
  assert.equal(readIntake("simulated.json").issues.filter((i) => i.key === "k1").length, 1);
});

test("AC-5: a live lock refuses a second run and the prune, and a stale lock is taken over and removed", async () => {
  fs.mkdirSync(intakeDir(), { recursive: true });
  const lock = path.join(intakeDir(), "intake.lock");
  fs.writeFileSync(lock, `${process.pid}\n`);
  for (const argv of [fast, ["--prune-only"]]) {
    const r = await cmd(argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /another intake run holds intake\.lock/);
    assert.equal(fs.readFileSync(lock, "utf8"), `${process.pid}\n`, "a live lock is not removed");
  }
  assert.equal(fs.existsSync(path.join(intakeDir(), "journal.json")), false);
  fs.writeFileSync(lock, `${deadPid()}\n`);
  const run = await cmd(fast);
  assert.equal(run.code, 0, run.err);
  assert.equal(fs.existsSync(lock), false, "the lock is released after the run");
  fs.writeFileSync(lock, `${deadPid()}\n`);
  const pruned = await cmd(["--prune-only"]);
  assert.equal(pruned.code, 0, pruned.err);
  assert.match(pruned.out, /and a stale lock/);
  assert.equal(fs.existsSync(lock), false);
});

test("AC-5: the first SIGINT aborts the run and releases the lock, and a second signal exits with 130", async () => {
  const ctl = new AbortController();
  const proc = new EventEmitter();
  const exits = [];
  handleSignals({ proc, ctl, exit: (c) => exits.push(c) });
  // The signal arrives during the wait between two publications.
  const r = await cmd(["--min-interval-ms", "5000"], {
    signal: ctl.signal,
    sleep: async () => {
      proc.emit("SIGINT");
      ctl.signal.throwIfAborted();
    },
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /cancelled \(SIGINT\)/);
  assert.equal(fs.existsSync(path.join(intakeDir(), "intake.lock")), false, "the lock is released");
  assert.deepEqual(readIntake("journal.json").entries.map((e) => e.key), ["k1"]);
  assert.deepEqual(exits, []);
  proc.emit("SIGTERM");
  assert.deepEqual(exits, [130]);
});

test("AC-5: a grant revoked during the run stops it with exit 1 and no second issue", async () => {
  const r = await cmd(["--min-interval-ms", "5000"], { sleep: async () => revoke() });
  assert.equal(r.code, 1);
  assert.match(r.err, /refused/);
  grant();
  assert.equal(fs.existsSync(path.join(intakeDir(), "intake.lock")), false);
  assert.equal(readIntake("simulated.json").issues.length, 1, "no second issue after the revocation");
  assert.deepEqual(names(intakeDir()).filter((n) => n.endsWith(".tmp")), []);
});

test("AC-5: --prune-only removes only the temp files of the folder and a stale lock, and no symlink", async () => {
  await cmd(fast);
  const d = intakeDir();
  const before = Object.fromEntries(["journal.json", "simulated.json", "quota.json"].map((f) => [f, fs.readFileSync(path.join(d, f), "utf8")]));
  const temps = [".journal.json.0123abcd.tmp", ".simulated.json.0123abcd.tmp", ".paused.json.0123abcd.tmp", ".quota.json.0123abcd.tmp", ".intake.lock.0123abcd.tmp"];
  for (const t of temps) fs.writeFileSync(path.join(d, t), "x");
  const keep = ["paused.json", "notes.txt", ".journal.json.zz.tmp", ".replay.json.0123abcd.tmp"];
  for (const k of keep) fs.writeFileSync(path.join(d, k), "keep");
  const outside = path.join(tmp, "outside.txt");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(d, ".quota.json.deadbeef.tmp"));
  fs.writeFileSync(path.join(d, "intake.lock"), `${deadPid()}\n`);
  const r = await cmd(["--prune-only"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pruned 5 scratch file\(s\) and a stale lock/);
  assert.deepEqual(names(d), [...keep, ".quota.json.deadbeef.tmp", "journal.json", "quota.json", "simulated.json"].sort());
  for (const [f, text] of Object.entries(before)) assert.equal(fs.readFileSync(path.join(d, f), "utf8"), text, f);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside");
});

test("AC-6: after a restart with an intent entry whose issue exists, the next run reconciles by key and makes no second issue", async () => {
  fs.mkdirSync(intakeDir(), { recursive: true });
  const entry = { key: "k1", fingerprint: "f-k1", state: "intent", attempts: 1, intentAt: at(NOW - HOUR), updatedAt: at(NOW - HOUR), issue: null, evidence: { issues: [], prs: [] } };
  fs.writeFileSync(path.join(intakeDir(), "journal.json"), `${JSON.stringify({ v: 1, kind: "eva.intake-journal", repository: SLUG, entries: [entry] })}\n`);
  fs.writeFileSync(path.join(intakeDir(), "simulated.json"), `${JSON.stringify({ v: 1, kind: "eva.intake-simulated", repository: SLUG, next: 8, issues: [{ number: 7, key: "k1", title: "t", createdAt: at(NOW - HOUR) }] })}\n`);
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /published k1 as simulated issue 7/);
  const sim = readIntake("simulated.json");
  assert.equal(sim.issues.filter((i) => i.key === "k1").length, 1, "no second issue for the key");
  assert.equal(readIntake("journal.json").entries.find((e) => e.key === "k1").issue, 7);
  // The other proposal is published as a new simulated issue after the reconciled one.
  assert.deepEqual(sim.issues.map((i) => i.key), ["k1", "k2"]);
  assert.equal(readIntake("quota.json").published, 1, "the reconcile of k1 used no slot, only the new issue of k2 did");
});

test("AC-6: the command has no flag that selects another publisher", async () => {
  const r = await cmd(["--publisher", "github"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: eva:intake/);
  assert.deepEqual(names(intakeDir()), []);
});

test("a standing pause stops the run with exit 0 and names the reason, and a missing proposals result is an error", async () => {
  fs.mkdirSync(intakeDir(), { recursive: true });
  fs.writeFileSync(path.join(intakeDir(), "paused.json"), `${JSON.stringify({ v: 1, kind: "eva.intake-pause", repository: SLUG, at: at(NOW), key: "k9", reason: "findByKey failed: boom" })}\n`);
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /paused at k9: findByKey failed: boom.*stopped: paused/);
  assert.equal(fs.existsSync(path.join(intakeDir(), "simulated.json")), false);
  assert.equal(fs.existsSync(path.join(intakeDir(), "quota.json")), false, "a paused run reserves no slot");
  fs.rmSync(path.join(intakeDir(), "paused.json"));
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ collectors: [] }));
  const none = await cmd(fast);
  assert.equal(none.code, 1);
  assert.match(none.err, /no proposals result/);
});

test("an intent key that the recheck rejects, and an intent whose issue is found by key, use no slot", async () => {
  // k1 has an intent entry from an earlier run, and its proposal is stale at the current revision. k2 is fresh.
  const stale = { ...proposal("k1"), revision: "b".repeat(40) };
  const report = { collectors: [{ id: "proposals", result: { v: 2, kind: "eva.proposals", repository: SLUG, proposals: [stale, proposal("k2")] } }] };
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify(report));
  fs.mkdirSync(intakeDir(), { recursive: true });
  const entry = { key: "k1", fingerprint: "f-k1", state: "intent", attempts: 1, intentAt: at(NOW - HOUR), updatedAt: at(NOW - HOUR), issue: null, evidence: { issues: [], prs: [] } };
  fs.writeFileSync(path.join(intakeDir(), "journal.json"), `${JSON.stringify({ v: 1, kind: "eva.intake-journal", repository: SLUG, entries: [entry] })}\n`);
  for (let run = 1; run <= 2; run++) {
    fs.rmSync(path.join(intakeDir(), "quota.json"), { force: true });
    const r = await cmd([...fast, "--max-issues", "1"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /skipped k1: stale/, `run ${run}`);
    // With --max-issues 1 the stale k1 must leave the slot free, so that k2 is published. (Old code gave the slot to k1 and
    // stopped at maxPerInvocation before k2.)
    assert.match(r.out, /published k2 as simulated issue \d+/, `run ${run}: k2 is published`);
    assert.match(r.out, /published 1 simulated issue\(s\) of 2 candidate\(s\); stopped: no/, `run ${run}`);
    assert.deepEqual(readIntake("simulated.json").issues.map((i) => i.key), ["k2"], `run ${run}: k2 is the only simulated issue`);
    assert.equal(readIntake("quota.json").published, 1, `run ${run}: only k2 took a slot`);
    fs.rmSync(path.join(intakeDir(), "simulated.json"), { force: true });
    // The entry of k2 goes, so that the next run starts from the same state.
    const journal = readIntake("journal.json");
    fs.writeFileSync(path.join(intakeDir(), "journal.json"), `${JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.key === "k1") })}\n`);
  }
});

test("the revision is read once for a run and again for none of the rechecks", async () => {
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.revisions, 1);
  const given = await cmd([...fast, "--revision", REV]);
  assert.equal(given.revisions, 0, "control: a given --revision starts no git");
});

// ---- --live: the live GitHub publisher with a fake gh runner ---------------------------------------------------

const LIVE_LABELS = { priority: "Priority:P3", triage: "Triage" };
// A live run. `gh` is the fake runner. `over` replaces any effect. The calls of the label reader and of the live loader are counted.
async function live(argv, gh, over = {}) {
  const extra = { labelReads: 0, liveLoads: 0 };
  const r = await cmd([...fast, "--live", ...argv], {
    gh: gh.run,
    labels: async () => (extra.labelReads++, LIVE_LABELS),
    loadLive: async () => (extra.liveLoads++, import("../scripts/eva/experiments/intake-publish.mjs")),
    ...over,
  });
  return { ...r, ...extra };
}

test("AC-1: without --live the simulated publisher runs in every mode and gh is never called", async () => {
  for (const mode of ["idle", "copilot", "autopilot"]) {
    fs.rmSync(intakeDir(), { recursive: true, force: true });
    setMode(mode);
    const gh = fakeGh();
    const r = await cmd(fast, { gh: gh.run });
    assert.equal(r.code, mode === "idle" ? 1 : 0, `${mode}: ${r.err}`);
    assert.equal(gh.calls.length, 0, `${mode}: no gh call`);
    if (mode !== "idle") assert.ok(names(intakeDir()).includes("simulated.json") && !names(intakeDir()).some((n) => n.startsWith("live-")), mode);
  }
});

test("AC-1: --live with a mode other than autopilot, or with no grant, stops with exit 1, calls no gh and loads no live module or label", async () => {
  for (const mode of [null, "idle", "copilot"]) {
    fs.rmSync(intakeDir(), { recursive: true, force: true });
    if (mode) setMode(mode);
    else fs.rmSync(stateDirOf(SLUG, env), { recursive: true, force: true });
    const gh = fakeGh();
    const r = await live([], gh);
    assert.equal(r.code, 1, String(mode));
    assert.match(r.err, /a live run needs autopilot|idle/, String(mode));
    assert.equal(gh.calls.length, 0, `${mode}: no gh call`);
    assert.equal(r.liveLoads + r.labelReads, 0, `${mode}: nothing live loaded`);
    assert.deepEqual(names(intakeDir()), [], `${mode}: no file`);
  }
  setMode("autopilot");
  revoke();
  const gh = fakeGh();
  const r = await live([], gh);
  assert.equal(r.code, 1);
  assert.match(r.err, /eva:intake is off:/);
  assert.equal(gh.calls.length + r.load + r.liveLoads + r.labelReads, 0);
  grant();
  assert.equal((await live([], gh)).code, 0, "control: with the grant and autopilot the same run goes on");
});

test("AC-1: a mode or a grant that changes during a live run stops it at the next check, with no further create call", async () => {
  for (const change of [() => setMode("copilot"), () => revoke()]) {
    fs.rmSync(intakeDir(), { recursive: true, force: true });
    grant();
    setMode("autopilot");
    const gh = fakeGh();
    // The wait between two publications runs the change.
    const r = await live([], gh, { sleep: async () => change() });
    assert.equal(r.code, 1, r.err);
    assert.equal(gh.creates(), 1, "only the first proposal was created");
  }
});

test("AC-3: a config with no P3 label or no Triage label refuses the live run before the lock and any write", async () => {
  setMode("autopilot");
  for (const labels of [{ priority: null, triage: "Triage" }, { priority: "Priority:P3", triage: null }, null]) {
    const gh = fakeGh();
    const r = await live([], gh, { labels: async () => labels });
    assert.equal(r.code, 1);
    assert.match(r.err, /P3 priority label and the Triage label/);
    assert.equal(gh.calls.length, 0);
    assert.deepEqual(names(intakeDir()), []);
  }
});

test("AC-3 AC-4: a live run creates marked P3 issues and records them in the live journal only, with the Eva origin lineage", async () => {
  setMode("autopilot");
  const gh = fakeGh();
  const r = await live([], gh);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /published k1 as live issue #1000/);
  assert.match(r.out, /published 2 live issue\(s\) of 2 candidate\(s\)/);
  assert.equal(gh.creates(), 2);
  const made = gh.issues.find((i) => i.title.includes("(k1)"));
  assert.deepEqual(made.labels, ["Priority:P3", "Triage"]);
  assert.match(made.body, /<!-- eva:key=k1 -->/);
  assert.match(made.body, /<!-- eva:origin=eva -->/);
  assert.match(made.body, /regression test/);
  assert.ok(names(intakeDir()).includes("live-journal.json"));
  assert.ok(!names(intakeDir()).includes("journal.json") && !names(intakeDir()).includes("simulated.json"), "no simulated file");
  const journal = readIntake("live-journal.json");
  assert.deepEqual(journal.entries.map((e) => [e.key, e.state, e.issue]), [["k1", "published", 1000], ["k2", "published", 1001]]);
  const { journalLineage } = await import("../scripts/eva/experiments/intake-journal.mjs");
  assert.deepEqual(journalLineage(journal).map((l) => [l.id, l.origin]), [["issue-1000", "eva"], ["issue-1001", "eva"]]);
  // Control: a second run finds both published and creates nothing.
  fs.rmSync(path.join(intakeDir(), "quota.json"), { force: true });
  const again = await live([], gh);
  assert.equal(again.code, 0, again.err);
  assert.equal(gh.creates(), 2);
});

test("AC-3: simulated issue numbers never enter the live journal", async () => {
  setMode("autopilot");
  assert.equal((await cmd([...fast, "--max-issues", "1"])).code, 0);
  assert.deepEqual(readIntake("journal.json").entries.map((e) => e.key), ["k1"]);
  fs.rmSync(path.join(intakeDir(), "quota.json"), { force: true });
  const gh = fakeGh();
  const r = await live(["--max-issues", "1"], gh);
  assert.equal(r.code, 0, r.err);
  assert.equal(gh.creates(), 1, "k1 is new for the live channel");
  assert.deepEqual(readIntake("live-journal.json").entries.map((e) => [e.key, e.issue]), [["k1", 1000]]);
});

test("AC-5: a create that times out after the issue landed gives one create call and one issue, recorded by key", async () => {
  setMode("autopilot");
  const gh = fakeGh({ createFails: "gh timed out", landOnFail: true });
  const r = await live(["--max-issues", "1"], gh);
  assert.equal(r.code, 0, r.err);
  assert.equal(gh.creates(), 1, "live mode does not retry");
  assert.equal(gh.issues.length, 1, "no duplicate");
  assert.match(r.out, /published k1 as live issue #1000/);
  assert.deepEqual(readIntake("live-journal.json").entries.map((e) => [e.key, e.state, e.issue]), [["k1", "published", 1000]]);
});

test("AC-5: a create that times out with nothing landed pauses with no second create, and the pause stands on the next run", async () => {
  setMode("autopilot");
  const gh = fakeGh({ createFails: "gh timed out" });
  const r = await live([], gh);
  assert.equal(r.code, 0, r.err);
  assert.equal(gh.creates(), 1);
  assert.match(r.out, /paused at k1: .*no create attempt is left/);
  assert.ok(names(intakeDir()).includes("live-paused.json") && !names(intakeDir()).includes("paused.json"));
  const next = await live([], gh);
  assert.match(next.out, /paused at k1: .*published 0 live issue\(s\)/);
  assert.equal(gh.creates(), 1, "the standing pause stops the next run");
});

test("AC-7: --prune-only removes the scratch files of the live journal and pause, and keeps the live files", async () => {
  fs.mkdirSync(intakeDir(), { recursive: true });
  for (const f of [".live-journal.json.0123abcd.tmp", ".live-paused.json.0123abcd.tmp", ".journal.json.0123abcd.tmp"]) fs.writeFileSync(path.join(intakeDir(), f), "x");
  for (const f of ["live-journal.json", "live-paused.json"]) fs.writeFileSync(path.join(intakeDir(), f), "{}");
  const r = await cmd(["--prune-only"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pruned 3 scratch file/);
  assert.deepEqual(names(intakeDir()), ["live-journal.json", "live-paused.json"]);
});

// The report is read once for the candidates and once for the recheck of each attempt. `change` runs on the recheck read.
const changeOnRecheck = (change) => {
  let reads = 0;
  return (f) => {
    if (f.endsWith("report.json") && ++reads === 2) change();
    return fs.readFileSync(f, "utf8");
  };
};

test("AC-1: a mode that changes to copilot during the recheck stops a live run inside create: exit 1, no create call, the key stays an intent", async () => {
  setMode("autopilot");
  const gh = fakeGh();
  const r = await live([], gh, { readFile: changeOnRecheck(() => setMode("copilot")) });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /a live run needs autopilot/);
  assert.equal(gh.creates(), 0);
  assert.deepEqual(readIntake("live-journal.json").entries.map((e) => [e.key, e.state, e.issue]), [["k1", "intent", null]]);
  assert.ok(!names(intakeDir()).includes("live-paused.json"), "an aborted run writes no pause");
  // Control: with no change during the recheck the same run creates the issue.
  fs.rmSync(intakeDir(), { recursive: true, force: true });
  setMode("autopilot");
  assert.equal((await live([], gh, { readFile: changeOnRecheck(() => {}) })).code, 0);
  assert.equal(gh.creates(), 2);
});

test("AC-1: a grant revoked during the recheck stops a live run with exit 1 and no create call", async () => {
  setMode("autopilot");
  const gh = fakeGh();
  const r = await live([], gh, { readFile: changeOnRecheck(() => revoke()) });
  assert.equal(r.code, 1, r.err);
  assert.equal(gh.creates(), 0);
});

test("AC-3: a live run from a checkout that is not the --repo repository refuses before the lock and any write", async () => {
  setMode("autopilot");
  const gh = fakeGh();
  // The default label reader, in this repository's own checkout: it is no checkout of SLUG.
  const r = await live([], gh, { labels: readLabels, cwd: process.cwd() });
  assert.equal(r.code, 1);
  assert.match(r.err, /must start in a checkout of acme\/gadgets/);
  assert.equal(gh.calls.length, 0);
  assert.deepEqual(names(intakeDir()), []);
});

const writeProposals = (proposals) => fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ collectors: [{ id: "proposals", result: { v: 2, kind: "eva.proposals", repository: SLUG, proposals } }] }));

test("AC-1, AC-3: two not-replayed proposals print one line each, the unchanged summary line, then the count line", async () => {
  writeProposals([{ ...proposal("n1"), detector: "other" }, { ...proposal("n2"), detector: "other" }]);
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split("\n").filter(Boolean), ["not eligible n1: not-replayed", "not eligible n2: not-replayed", "published 0 simulated issue(s) of 0 candidate(s); stopped: no", "rejected not-replayed: 2"]);
});

test("AC-2: a reason with count 0 prints no line and the count lines follow the order of REJECTION_REASONS", async () => {
  writeProposals([{ ...proposal("s1"), revision: "b".repeat(40) }, { ...proposal("n1"), detector: "other" }, proposal("k1")]);
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.split("\n").filter((l) => l.startsWith("rejected "));
  assert.deepEqual(lines, ["rejected not-replayed: 1", "rejected stale: 1"]);
  assert.match(r.out, /published 1 simulated issue\(s\) of 1 candidate\(s\); stopped: no\n/);
});

test("AC-4: a key with an intent entry is a candidate and is not listed as rejected; an empty or multi-line key prints on one line", async () => {
  writeProposals([{ ...proposal("k1"), revision: "b".repeat(40) }, { ...proposal("a\nb"), detector: "other" }, { ...proposal(""), detector: "other" }]);
  fs.mkdirSync(intakeDir(), { recursive: true });
  const entry = { key: "k1", fingerprint: "f-k1", state: "intent", attempts: 1, intentAt: at(NOW - HOUR), updatedAt: at(NOW - HOUR), issue: null, evidence: { issues: [], prs: [] } };
  fs.writeFileSync(path.join(intakeDir(), "journal.json"), `${JSON.stringify({ v: 1, kind: "eva.intake-journal", repository: SLUG, entries: [entry] })}\n`);
  const r = await cmd(fast);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /not eligible k1/);
  assert.match(r.out, /skipped k1: stale/);
  assert.match(r.out, /^not eligible "a\\nb": invalid$/m);
  assert.match(r.out, /^not eligible \(no key\): invalid$/m);
  assert.match(r.out, /^rejected invalid: 2$/m);
  assert.doesNotMatch(r.out, /rejected stale/);
});
