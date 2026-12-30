import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as v2 from "../workflow/lib/config/commands.mjs";
import { storeFor } from "../workflow/lib/config/runtime.mjs";
import { statePath } from "../workflow/lib/state.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { PACKAGE_ROOT, bin } from "./workflow-cli-helper.mjs";

test("cli: supervisor start claims and prints the session's facts in one call; checkpoint fails while a decision is open", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
    useLocalProfile(repo);
    const env = { ...process.env, PASEO_AGENT_ID: "paseo-ov", PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    // The state folder and the rule come from the libraries the commands call: no command line start for them.
    const dir = statePath(repo);
    v2.ruleAdd(storeFor(repo), "Land docs-only PRs without asking", { by: "alice" });
    const started = Date.now();
    const r = run("supervisor", "start");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - started < 10_000, "supervisor start returns within 10 s");
    for (const part of [/^supervisor [0-9a-f]{8} online/, /^Profile +default/m, /^Briefs +to this session's agent paseo-ov/m, /^Quota/m, /^Rules\n {2}rule-\S+ +rule: Land docs-only PRs/m, /^Open decisions +none/m, /^Runs +none running/m, /^Summary +no snapshot yet/m]) assert.match(r.stdout, part);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "supervisor-session.json"), "utf8")).paseoAgentId, "paseo-ov");
    const again = run("supervisor", "start");
    assert.equal(again.status, 0, "the same Paseo session starting again resumes its claim");
    assert.match(again.stdout, /online \(claim refreshed\)/);
    const other = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "start"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-other" } });
    assert.equal(other.status, 1, "a second session is refused while the first is online");
    assert.equal(run("supervisor", "checkpoint").status, 0);
    const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
    requestDecision(dir, { kind: "stalled", key: "stall:x", ref: { pr: 5 }, question: "Run x was lost twice.", options: [{ id: "retry", label: "Run the verifier again", effect: "a fresh run" }, { id: "hold", label: "Hold PR #5", effect: "a runtime hold" }] });
    const c = run("supervisor", "checkpoint");
    assert.equal(c.status, 1);
    assert.match(c.stdout, /1 decision\(s\) unanswered[\s\S]*apm-flow decide d-1 <retry\|hold>/);
    assert.equal(run("supervisor", "mode", "autopilot").status, 2, "an agent session cannot switch supervisor mode");
    const modeFile = path.join(dir, "supervisor-mode.json");
    const session = path.join(dir, "supervisor-session.json");
    const seen = new Date(Date.now() - 25 * 60_000).toISOString();
    const claim = { id: "old", host: "fixture", since: seen, seen, paseoAgentId: "previous" };
    const mode = { mode: "autopilot", authorizedAgentId: env.PASEO_AGENT_ID };
    const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
    const status = () => run("supervisor", "status").stdout;
    stateOf(dir).doc("supervisor").set({ quiet: { reason: "quota", until: null } });
    save(session, claim);
    save(modeFile, mode);
    const checkState = () => {
      assert.deepEqual(JSON.parse(fs.readFileSync(session)), claim);
      assert.deepEqual(JSON.parse(fs.readFileSync(modeFile)), mode);
    };
    const output = status();
    assert.match(output, /mode: autopilot; quiet period \(quota\) until unknown/);
    assert.ok(output.includes(`caller: paseo-ov; holder: previous; seen: ${seen}; binding: paseo-ov`));
    checkState();
    const refusal = run("supervisor", "start");
    assert.equal(refusal.status, 1);
    assert.match(refusal.stderr, /another supervisor is online/);
    checkState();
    save(session, { ...claim, paseoAgentId: env.PASEO_AGENT_ID });
    assert.match(status(), /caller: paseo-ov; holder: paseo-ov/);
    save(modeFile, { mode: "autopilot" });
    assert.match(status(), /binding: absent/);
    save(modeFile, { mode: "autopilot", authorizePending: true });
    save(session, { ...claim, paseoAgentId: undefined });
    assert.match(status(), /holder: unknown; seen: .*; binding: pending/);
    save(session, { ...claim, seen: "2000-01-01T00:00:00Z" });
    assert.match(status(), /no supervisor session online.*holder: none; seen: none/);
    fs.unlinkSync(modeFile);
    fs.unlinkSync(session);
    const read = run("supervisor", "mode", "--json");
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(Object.keys(JSON.parse(read.stdout)).sort(), ["mode", "source"]);
    assert.equal(fs.existsSync(modeFile), false, "reading the mode writes nothing");
    for (const args of [["autopilot", "--json"], ["--json", "autopilot"], ["--by", "alice", "autopilot"]]) {
      assert.equal(run("supervisor", "mode", ...args).status, 2, `an agent session cannot switch the mode with ${args.join(" ")}`);
    }
    assert.equal(fs.existsSync(modeFile), false);
    const asMaintainer = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--by", "alice", "autopilot"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(asMaintainer.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).by, "alice");
    const maintainerRead = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--json"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(JSON.parse(maintainerRead.stdout).mode, "autopilot");
    const byOnly = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--by", "idle"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(byOnly.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).mode, "autopilot", "--by <value> alone changes nothing");
    assert.equal(run("decide", "d-1", "retry").status, 0);
    assert.equal(run("supervisor", "checkpoint").status, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("successor instructions cover the incident and repeat brief", () => {
  const skill = fs.readFileSync(path.join(PACKAGE_ROOT, "skills/apm-supervisor/SKILL.md"), "utf8");
  const section = (heading) => skill.split(heading)[1].split("\n##")[0];
  const start = section("## 1. Start");
  const ack = section("## 2. Standing");
  const filing = section("### 4.5 Find");
  for (const phrase of ["supervisor status", "verified facts", "unknowns", "maintainer action",
    ' "another supervisor is claiming right now", check status and retry plain start without force',
    'Only "another supervisor is online" indicates a held claim conflict',
    "consent", "--force", "same claim is still held", "permission refusal", "ack guard", "section 4.5"]) {
    assert.ok(start.includes(phrase), phrase);
  }
  const rejectedBatch = [{ pr: 2590, approvedOnHead: false }, { pr: 2589, approvedOnHead: false }];
  for (const event of rejectedBatch) {
    assert.ok(ack.includes(`#${event.pr}`));
    assert.ok(ack.includes(`approvedOnHead: ${event.approvedOnHead}`));
  }
  for (const phrase of ["live head", "confirmed approvals", "do not approve again", "acks nothing",
    "run supervisor approve first even if GitHub shows APPROVED", "already APPROVED on head",
    "same PR and full head", "no skip reason", "--skip-approval",
    "only when the live check cannot confirm an approval", "On a repeat brief, check live state",
    "section 4.5"]) assert.ok(ack.includes(phrase), phrase);
  for (const phrase of ["each distinct systemic or repeated failure", "Search", "open issue",
    "request check", "request file", "--state Triage", "supervisor defect", "once",
    "held", "which defect"]) assert.ok(filing.includes(phrase), phrase);
});

test("cli: decide answers a maintainer-only decision as the gh login when it is a listed maintainer, and refuses anyone else", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/gadgets.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
    useLocalProfile(repo);
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    for (const k of ["PASEO_AGENT_ID", "APM_ROLE", "ANTIGRAVITY_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "APM_IDENTITY"]) delete env[k];
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    const dir = statePath(repo);
    const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
    const ask = (issue) => requestDecision(dir, { kind: "implementer-handoff", key: `handoff:${issue}`, ref: { issue }, question: `Move #${issue}?`, options: [{ id: "model-1", label: `Move #${issue} to codex`, effect: "pinned to codex" }, { id: "wait", label: "Keep claude and wait", effect: "nothing changes" }], maintainerOnly: true });
    ask(12);
    env.STUB_GH_LOGIN = "alice";
    const ok = run("decide", "d-1", "model-1");
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /d-1: model-1/);
    ask(13);
    env.STUB_GH_LOGIN = "mallory";
    const refused = run("decide", "d-2", "model-1", "--by", "alice");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /not in configured maintainers/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
