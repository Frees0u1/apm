// apm-flow epic park|release: the shared operation setEpicParked with a fake gh and a temporary state directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setEpicParked } from "../workflow/lib/epic-park.mjs";
import { makeGh } from "../workflow/lib/github.mjs";
import { parkedWork } from "../workflow/lib/parked.mjs";
import { readSnapshot, writeSnapshot, SNAPSHOT_VERSION } from "../workflow/lib/engine/snapshot.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";
import { MANIFEST } from "../workflow/lib/manifest.mjs";
import { runCli } from "./cli-run-helper.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-epic-root-"));
const config = { maintainers: ["alice"], root };
const L = (...names) => names.map((name) => ({ name }));

function fakeGh(view, { editError = null } = {}) {
  const calls = [];
  // The same shape as makeGh returns: a plain object, so a call to the object itself throws.
  return {
    gh: (...args) => {
      calls.push(args);
      if (editError) throw new Error(editError);
      return "";
    },
    json: (...args) => {
      calls.push(args);
      if (view instanceof Error) throw view;
      return view;
    },
    calls,
  };
}
const writes = (gh) => gh.calls.filter((c) => c[0] === "issue" && c[1] === "edit");
const run = (gh, over = {}) => setEpicParked({ gh, config, issue: 5, parked: true, env: {}, loginOf: () => "Alice", ...over });
const epicView = (...labels) => ({ number: 5, state: "OPEN", labels: L("Epic", ...labels) });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-epic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const snapshotOf = (labels) => ({
  v: SNAPSHOT_VERSION, at: new Date().toISOString(), repo: repoSlug(root), prs: [],
  issues: [{ number: 5, body: "- [ ] #6 item <!-- apm:child a -->", labels: L(...labels) }, { number: 6, body: "", labels: [] }],
});

test("park adds only Epic:Parked, release removes only it (exact gh arguments)", () => {
  const park = fakeGh(epicView("Ready"));
  assert.deepEqual(run(park), { issue: 5, parked: true, changed: true });
  assert.deepEqual(writes(park), [["issue", "edit", "5", "--add-label", "Epic:Parked"]]);
  const release = fakeGh(epicView("Epic:Parked"));
  assert.deepEqual(run(release, { parked: false }), { issue: 5, parked: false, changed: true });
  assert.deepEqual(writes(release), [["issue", "edit", "5", "--remove-label", "Epic:Parked"]]);
});

test("a real makeGh object with a stub runner: park and release write through gh.gh (the CLI wiring)", () => {
  for (const [parked, labels, flag] of [[true, [], "--add-label"], [false, ["Epic:Parked"], "--remove-label"]]) {
    const seen = [];
    const runner = (_cmd, args) => {
      seen.push(args);
      return args[0] === "issue" && args[1] === "view" ? JSON.stringify(epicView(...labels)) : "";
    };
    const gh = makeGh(root, { runner });
    assert.deepEqual(run(gh, { parked }), { issue: 5, parked, changed: true });
    assert.deepEqual(seen.filter((a) => a[1] === "edit"), [["issue", "edit", "5", flag, "Epic:Parked"]]);
  }
});

test("a repeat call writes nothing and reports changed: false", () => {
  const parked = fakeGh(epicView("Epic:Parked"));
  assert.deepEqual(run(parked), { issue: 5, parked: true, changed: false });
  const released = fakeGh(epicView());
  assert.deepEqual(run(released, { parked: false }), { issue: 5, parked: false, changed: false });
  assert.equal(writes(parked).length + writes(released).length, 0);
});

test("refused targets: not a number, missing, closed, no Epic label; no write", () => {
  const cases = [
    [{ issue: Number("x") }, epicView(), /positive integer/],
    [{ issue: 0 }, epicView(), /positive integer/],
    [{}, new Error("Could not resolve to an issue"), /#5 could not be read/],
    [{}, { number: 5, state: "CLOSED", labels: L("Epic") }, /#5 is closed/],
    [{}, { number: 5, state: "OPEN", labels: L("Ready") }, /not an epic \(no Epic label\)/],
  ];
  for (const [over, view, re] of cases) {
    const gh = fakeGh(view);
    assert.throws(() => run(gh, over), re);
    assert.equal(writes(gh).length, 0);
  }
});

test("refused callers: agent session, other login, signed out gh, unreadable config; no write", () => {
  const callers = [
    [{ env: { PASEO_AGENT_ID: "a1" } }, /agent session/],
    [{ env: { APM_ROLE: "implementer" } }, /agent session/],
    [{ env: { APM_IDENTITY: "app" } }, /agent session/],
    [{ loginOf: () => "mallory" }, /mallory.*not a configured maintainer/],
    [{ loginOf: () => null }, /no gh login/],
    [{ config: {} }, /no maintainers/],
    [{ config: null }, /no maintainers/],
  ];
  for (const [over, re] of callers) {
    const gh = fakeGh(epicView());
    assert.throws(() => run(gh, over), re);
    assert.equal(gh.calls.length, 0, "no gh call at all before the caller is authorized");
  }
});

test("a failed write throws, names labels sync for a missing label and leaves the snapshot alone", (t) => {
  const dir = tmpDir(t);
  writeSnapshot(dir, snapshotOf([]));
  const before = JSON.stringify(readSnapshot(dir));
  const gh = fakeGh(epicView(), { editError: "'Epic:Parked' not found" });
  assert.throws(() => run(gh, { dir }), /apm-flow labels sync/);
  assert.equal(JSON.stringify(readSnapshot(dir)), before);
  const other = fakeGh(epicView(), { editError: "HTTP 500" });
  assert.throws(() => run(other, { dir }), /could not add Epic:Parked on #5: HTTP 500$/);
});

test("success patches that issue's labels in the cached snapshot", (t) => {
  const dir = tmpDir(t);
  writeSnapshot(dir, { ...snapshotOf(["Epic"]), issues: [{ number: 5, body: "- [ ] #6 item <!-- apm:child a -->", labels: L("Epic") }, { number: 6, body: "", labels: L("Ready") }] });
  assert.equal(parkedWork(readSnapshot(dir).issues).size, 0);
  run(fakeGh(epicView()), { dir });
  const snap = readSnapshot(dir);
  assert.deepEqual(snap.issues[0].labels, L("Epic", "Epic:Parked"));
  assert.deepEqual(snap.issues[1].labels, L("Ready"), "other issues untouched");
  assert.equal(parkedWork(snap.issues).get(6), 5);
  run(fakeGh(epicView("Epic:Parked")), { dir, parked: false });
  assert.equal(parkedWork(readSnapshot(dir).issues).size, 0);
});

test("the snapshot of another repository, or one without the issue, is left alone", (t) => {
  const dir = tmpDir(t);
  writeSnapshot(dir, { ...snapshotOf(["Epic"]), repo: "other/repo" });
  const before = JSON.stringify(readSnapshot(dir));
  run(fakeGh(epicView()), { dir });
  assert.equal(JSON.stringify(readSnapshot(dir)), before);
  const dir2 = tmpDir(t);
  writeSnapshot(dir2, { ...snapshotOf([]), issues: [] });
  run(fakeGh(epicView()), { dir: dir2 });
  assert.deepEqual(readSnapshot(dir2).issues, []);
  run(fakeGh(epicView()), { dir: tmpDir(t) }); // no snapshot at all
});

test("a snapshot that cannot be updated does not fail a write that already succeeded", (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, "not-a-state-dir");
  fs.writeFileSync(file, "x");
  const gh = fakeGh(epicView());
  assert.deepEqual(run(gh, { dir: file }), { issue: 5, parked: true, changed: true });
  assert.equal(writes(gh).length, 1);
});

test("a GH_REPO for another repository is refused before any gh call; the checkout's own repository is fine", () => {
  const gh = fakeGh(epicView());
  assert.throws(() => run(gh, { env: { GH_REPO: "other/repo" } }), /GH_REPO names other\/repo/);
  assert.equal(gh.calls.length, 0);
  const own = fakeGh(epicView());
  assert.equal(run(own, { env: { GH_REPO: repoSlug(root).toUpperCase() } }).changed, true);
  assert.equal(run(fakeGh(epicView()), { env: { GH_REPO: `https://github.com/${repoSlug(root)}.git` } }).changed, true);
});

test("CLI: --json is an accepted flag, and the target must be exactly one number", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "apm-epic-cli-"));
  try {
    for (const argv of [["epic", "park", "-5", "6"], ["epic", "release", "5", "6"], ["epic", "park"], ["epic", "park", "x"], ["epic", "toggle", "5"]]) {
      const r = await runCli(argv, { cwd });
      assert.notEqual(r.code, 0, argv.join(" "));
      assert.match(r.stderr, /epic park <n> \[--json\] \| epic release <n> \[--json\]/, argv.join(" "));
    }
    for (const argv of [["epic", "park", "5", "--json"], ["epic", "release", "5", "--json"]]) {
      const r = await runCli(argv, { cwd });
      assert.doesNotMatch(r.stderr, /unknown flag/, argv.join(" "));
      assert.doesNotMatch(r.stderr, /epic park <n> \[--json\] \| epic release/, "the arguments are valid; the failure is the missing repository");
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the manifest gives epic to no role", () => {
  assert.deepEqual(MANIFEST.epic.roles, []);
  assert.deepEqual(MANIFEST.epic.caps, ["gh-write", "state"]);
});
