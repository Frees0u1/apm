// The run trace: a few fixed scenarios driven through the engine tick on the memory backend, with a fixed clock and a
// fixed id sequence, written as one JSON line per tick (events in, state, events out). The same code gives the same
// bytes, so a change to the engine shows up as a diff of the trace (docs/development.md, "Run trace").
// The engine code is loaded from `root` (a checkout, or the paths of TRACE_PATHS extracted from another ref), so one
// scenario file traces either side of a change.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { labelNames } from "../../shared/queue-order.mjs";

// Every path under the package root that the traced engine code reads. `npm run trace -- --ref` extracts these from the
// ref; a test traces a copy that holds only these, so a path the engine reads but the list lacks fails there.
export const TRACE_PATHS = ["workflow", "shared", "server", "skills", "package.json"];

const START = Date.parse("2026-12-06T10:00:00Z");
const STEP_MS = 30_000;
const HEAD = "f".repeat(40);
const reportText = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
const plan = { v: 1, size: "S", ac: ["AC-1 it works"], nonGoals: [], paths: ["src/x.mjs"], review: { reviewers: [], why: "a small change" } };

// Plain data with sorted keys, so object insertion order never shows in the trace.
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
  return value;
}

// The scenarios: each a name and the steps of one engine, a step being what happens before a tick.
// `act` drives the memory backend ({ mem, run, issue }); `issues` replaces the snapshot's issues.
const SCENARIOS = [
  {
    name: "implementer-handover",
    steps: [
      { label: "a Ready issue starts an implementer", issues: [["Ready"]] },
      { label: "the implementer asks for a permission", act: (c) => c.mem.ask(c.run("implementer")) },
      { label: "the maintainer answers it in Paseo", act: (c) => c.mem.answer(c.run("implementer")) },
      { label: "the implementer ends with an awaiting-approval report; routing starts the verifier", prs: true, act: (c) => c.mem.finish(c.run("implementer"), reportText({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }), c.at()) },
    ],
  },
  {
    name: "verifier-pass",
    steps: [
      { label: "a Ready issue starts an implementer", issues: [["Ready"]] },
      { label: "the implementer hands over; the verifier starts", prs: true, act: (c) => c.mem.finish(c.run("implementer"), reportText({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }), c.at()) },
      { label: "the verifier passes the head", act: (c) => c.mem.finish(c.run("verifier"), reportText({ role: "verifier", issue: 12, pr: 30, status: "pass", next: "maintainer", head: HEAD }), c.at()) },
    ],
  },
  {
    name: "verifier-fail",
    steps: [
      { label: "a Ready issue starts an implementer", issues: [["Ready"]] },
      { label: "the implementer hands over; the verifier starts", prs: true, act: (c) => c.mem.finish(c.run("implementer"), reportText({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }), c.at()) },
      { label: "the verifier fails the head", act: (c) => c.mem.finish(c.run("verifier"), reportText({ role: "verifier", issue: 12, pr: 30, status: "fail", next: "implementer", head: HEAD }), c.at()) },
    ],
  },
  {
    name: "broker",
    steps: [
      { label: "a Ready issue starts an implementer", issues: [["Ready"]] },
      { label: "a request inside the policy, one clearly forbidden and one for the maintainer", act: (c) => {
        c.mem.ask(c.run("implementer"), bash("p1", "git status"));
        c.mem.ask(c.run("implementer"), bash("p2", "gh pr merge 5 --squash"));
        c.mem.ask(c.run("implementer"), bash("p3", "npm pack left-pad version"));
      } },
      { label: "the maintainer answers the escalated request", act: (c) => c.mem.answer(c.run("implementer"), "p3") },
    ],
  },
  {
    name: "handback",
    steps: [
      { label: "a verifier fail waits on a PR whose implementer APM never started: one hand-back card, no agent", issues: [["PendingReview"]], prs: true, post: { key: "verifier:fail", kind: "revise", source: "verifier", text: "The verifier failed the head." } },
      { label: "the next tick opens no second card", prs: true },
    ],
  },
  {
    name: "confine",
    worktree: true,
    steps: [{ label: "a start confines the worktree before the agent runs", issues: [["Ready"]] }],
  },
];

// Runs every scenario against the engine code under `root`; returns the trace text (one JSON line per tick), or throws
// when that code has no id seam to fix its run ids.
export async function runScenarios(root, { tmpBase = os.tmpdir() } = {}) {
  const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  const [{ parseConfig, KIT_ROOT }, store, runs, { memoryBackend }, { writeSnapshot }, { tick }, { planBlock }, { filesState }, impl] = await Promise.all([
    load("workflow/lib/config.mjs"), load("workflow/lib/engine/store.mjs"), load("workflow/lib/engine/runs.mjs"),
    load("workflow/lib/engine/backends/memory.mjs"), load("workflow/lib/engine/snapshot.mjs"), load("workflow/lib/engine/tick.mjs"), load("workflow/lib/plan.mjs"), load("workflow/lib/engine/state/index.mjs"), load("workflow/lib/engine/implementers.mjs"),
  ]);
  if (typeof store.setIdSource !== "function") throw new Error("this code has no id source (setIdSource): it cannot produce a trace");
  const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
  const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
  // The template sets no test command; the scenarios name one, so the confine policy keeps its test rule.
  const config = { ...base, commands: { ...base.commands, test: "npm test" }, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
  const planItem = { body: `<!-- apm:report -->\n<!-- apm:plan -->\nPlan.\n\nAcceptance criteria\n- [ ] AC-1 it works\n\n${planBlock(plan)}\n`, at: "2026-01-01T00:00:00Z", login: "alice", bot: false };
  const lines = [];

  for (const scenario of SCENARIOS) {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, "apm-trace-")));
    try {
      const dir = path.join(tmp, "engine");
      fs.mkdirSync(dir, { recursive: true });
      const worktree = path.join(tmp, "worktree");
      if (scenario.worktree) {
        // A linked worktree of a throwaway local repository, as an implementer's checkout is.
        const repo = path.join(tmp, "repo");
        const git = (...a) => execFileSync("git", ["-c", "user.name=trace", "-c", "user.email=trace@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "pipe" });
        fs.mkdirSync(repo, { recursive: true });
        git("init", "-q", "-b", "main");
        git("commit", "-q", "--allow-empty", "-m", "init");
        git("worktree", "add", "-q", "-b", "agent/issue-12", worktree);
      }
      // Ids repeat in every scenario: r01, r02, ...
      let seq = 0;
      store.setIdSource((bytes) => String(++seq).padStart(bytes * 2, "0"));
      let clock = START;
      const mem = memoryBackend();
      const issueOf = (labels) => ({ number: 12, title: "Issue 12", body: "", labels: labels.map((name) => ({ name })), items: [planItem], complete: true });
      let issues = [];
      let withPr = false;
      const snapshot = () => ({ v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs: withPr ? [{ number: 30, title: "PR 30", isDraft: false, author: { login: "alice" }, headRefName: "agent/issue-12", baseRefName: "main", isCrossRepository: false, headRefOid: HEAD, labels: [], comments: [], reviewItems: [], complete: true }] : [] });
      writeSnapshot(dir, snapshot());
      const engine = {
        dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, host: "trace-host", backends: { memory: mem },
        launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: scenario.worktree ? worktree : "/nonexistent/worktree", title: "Fix it" }) },
        github: { refresh: () => snapshot() },
      };
      const ctx = {
        mem,
        at: () => new Date(clock).toISOString(),
        run: (role) => runs.listRuns(dir, { role })[0].run,
      };
      // What leaks the machine: the temp folder and the process id.
      const clean = (value) => {
        if (typeof value === "string") return value.split(tmp).join("<tmp>");
        if (Array.isArray(value)) return value.map(clean);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "pid" ? "<pid>" : clean(v)]));
        return value;
      };
      const readAll = (sub) => {
        const d = path.join(dir, sub);
        if (!fs.existsSync(d)) return {};
        const out = {};
        for (const name of fs.readdirSync(d).sort()) {
          const file = path.join(d, name);
          if (fs.statSync(file).isFile()) out[name] = JSON.parse(fs.readFileSync(file, "utf8"));
          else out[name] = readAll(path.join(sub, name));
        }
        return out;
      };
      const readFile = (name) => (fs.existsSync(path.join(dir, name)) ? JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) : null);
      let eventsSeen = 0;
      let sentSeen = 0;
      let callsSeen = 0;
      let n = 0;
      for (const step of scenario.steps) {
        n += 1;
        clock += STEP_MS;
        const before = { mem: mem.agents.size };
        if (step.issues) issues = step.issues.map(issueOf);
        if (step.prs) withPr = true;
        if (step.post) impl.postEvent(engine.state, 12, { ...step.post, head: HEAD, pr: 30 }, clock);
        step.act?.(ctx);
        const result = await tick(engine);
        const events = store.readEvents(dir);
        const confined = events.slice(eventsSeen).filter((e) => e.kind === "run.confine" && e.file);
        const line = {
          scenario: scenario.name,
          tick: n,
          at: new Date(clock).toISOString(),
          in: { step: step.label, snapshot: { issues: issues.map((i) => ({ number: i.number, labels: labelNames(i) })) }, agents: before.mem },
          state: {
            runs: readAll("runs"), bindings: readAll("implementers"), queue: readFile("queue.json"), decisions: readAll("decisions"), signals: readAll("signals"), stalls: readFile("stalls.json"),
          },
          out: {
            tick: { started: result.started.map((s) => s.run), errors: result.errors, signals: result.signals },
            events: events.slice(eventsSeen),
            sent: mem.sent.slice(sentSeen),
            calls: mem.calls.slice(callsSeen),
            agents: [...mem.agents.values()].map((a) => ({ id: a.handle.agentId, labels: a.labels, status: a.status, requests: a.requests.map((r) => r.id), archived: a.archived })),
            confinement: confined.map((e) => ({ file: path.relative(tmp, e.file), text: fs.existsSync(e.file) ? fs.readFileSync(e.file, "utf8") : null })),
          },
        };
        eventsSeen = events.length;
        sentSeen = mem.sent.length;
        callsSeen = mem.calls.length;
        lines.push(JSON.stringify(sorted(clean(line))));
      }
    } finally {
      store.setIdSource(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  return lines.join("\n") + "\n";
}
