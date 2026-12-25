import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { runEngineActionCli } from "../workflow/lib/engine/cli.mjs";
import { showDecision } from "../workflow/lib/engine/reads.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { scratch, stalled } from "./engine-cli-helper.mjs";

// The decide tests keep their real starts where the wiring of bin/apm-flow.mjs is under test: the exit codes and the gh
// login. The agent-session cases are in workflow-engine-cli-decide-agent.test.mjs. `decide show` needs only its result
// and runs in the test process.

test("cli: decide answers an open decision once; decide list shows them with facts and effects", (t) => {
  const { dir, run } = scratch(t);
  assert.match(run("decide", "list").stdout, /no open decision requests/);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  const listed = run("decide", "list").stdout;
  assert.match(listed, /^Decision d-1 \(stalled, PR #7\): PR #7 stalled: the verifier was lost twice\. Facts: original model codex\/gpt-5; proposed model the profile's choice when the run starts; quota now: codex available\./);
  assert.match(listed, /retry \(Run the verifier again\): a fresh verifier run starts \| hold \(Hold PR #7\): a runtime hold/);
  const bad = run("decide", "d-1", "Q");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /offers retry, hold, not Q/);
  const r = run("decide", "--note", "try once more", "d-1", "RETRY");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: retry \(try once more\); the engine applies it on its next tick/);
  assert.equal(run("decide", "d-1", "hold").status, 2);
  assert.match(run("decide", "list", "--all").stdout, /d-1 answered: retry \(try once more\)/);
});

test("cli: decide refuses a note with private information and leaves the decision open (#1964 AC-3)", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  const privatePath = ["", "Users", "example", "project", "file"].join("/");
  const r = run("decide", "--note", `see ${privatePath}`, "d-1", "retry");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /possible private information \(home path\); write it again/);
  assert.ok(!r.stderr.includes(privatePath), "the message names the category only");
  assert.equal(decisions.readDecision(dir, "d-1").status, "open");
  assert.equal(readEvents(dir).filter((e) => e.kind === "decision.answer").length, 0);
  assert.equal(run("decide", "--note", "see https://example.com/repo/home/zh-CN/", "d-1", "retry").status, 0);
});

test("cli: decide show prints one decision, open or answered; an unknown id fails (#442)", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  assert.match(showDecision(dir, "d-1", false).out, /^Decision d-1 \(stalled, PR #7\)/);
  assert.equal(JSON.parse(showDecision(dir, "d-1", true).out).id, "d-1");
  decisions.decide(dir, "d-1", "retry", { note: "again", by: "alice" });
  assert.match(showDecision(dir, "d-1", false).out, /d-1 answered: retry \(again\)/);
  assert.throws(() => showDecision(dir, "d-9", false), (e) => /no decision d-9/.test(e.message) && !e.usage);
  // The exit code 1 and the message on stderr are the CLI's.
  const none = run("decide", "show", "d-9");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no decision d-9/);
});

test("cli: decide recommend stores the supervisor's recommendation; a newer decision supersedes the older one", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled once.");
  const r = run("decide", "recommend", "d-1", "hold", "--why", "CI is down today");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: recommended hold; answer it with apm-flow decide/);
  assert.equal(run("decide", "recommend", "d-1", "hold").status, 2, "a recommendation needs --why");
  assert.equal(run("decide", "recommend", "d-1", "nope", "--why", "x").status, 2);
  assert.match(run("decide", "list").stdout, /The supervisor recommends hold: CI is down today\./);
  assert.equal(decisions.readDecision(dir, "d-1").status, "open", "a recommendation answers nothing");
  stalled(dir, "stall:b", "PR #7 stalled again.");
  const all = run("decide", "list", "--all").stdout;
  assert.match(all, /d-1 superseded by d-2/);
  assert.equal(decisions.openDecisions(dir).length, 1);
});

test("cli: engine permission with invalid --answers closes the Paseo connection and ends as a usage error (exit 2) (#1631)", async () => {
  let closed = 0;
  const fail = (m) => { throw Object.assign(new Error(m), { exitCode: 2 }); };
  await assert.rejects(
    runEngineActionCli({
      sub: "permission", id: "supervisor", request: "q1", answer: "answer", dir: "/unused", root: "/unused", by: "alice",
      option: (name, d) => d, flag: () => false, fail, loadConfig: () => ({}), store: null,
      connect: async () => ({ api: {}, client: null, close: async () => { closed++; } }),
    }),
    (e) => e.exitCode === 2 && /requires --answers/.test(e.message),
  );
  assert.equal(closed, 1, "the connection is closed although the command refused");
});

test("cli: decide enforces option-level maintainerOnly and --on authorization, surfaces NOTE_REQUIRED, and shows rejection history (#699)", (t) => {
  const { dir, run, env } = scratch(t);
  env.STUB_GH_LOGIN = "localuser";
  const { decision: stall } = decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:verifier:695@1", target: "pr-695", ref: { issue: 664, pr: 695 },
    question: "PR #695 stalled: verifier failed.",
    options: [
      { id: "retry", label: "Run the verifier again", effect: "starts a fresh verifier", maintainerOnly: true },
      { id: "hold", label: "Hold PR #695", effect: "holds PR #695", subscribable: true },
    ],
  });
  // gh signed in as a non-maintainer (maintainers: ["alice"]) is refused for option-level maintainerOnly and --on,
  // whatever --by claims.
  const badRetry = run("decide", stall.id, "retry", "--by", "alice");
  assert.equal(badRetry.status, 2, badRetry.stderr);
  assert.match(badRetry.stderr, /option retry of decision d-1 is maintainer-only: "localuser" is not in configured maintainers/);
  assert.equal(decisions.readDecision(dir, stall.id).status, "open");

  const badOn = run("decide", stall.id, "hold", "--on", "main-green", "--by", "alice");
  assert.equal(badOn.status, 2, badOn.stderr);
  assert.match(badOn.stderr, /--on releases the hold into a maintainer-only retry: "localuser" is not in configured maintainers/);
  assert.equal(decisions.readDecision(dir, stall.id).status, "open");

  // NOTE_REQUIRED surfaces cleanly with exit 2.
  const { decision: ask } = decisions.requestDecision(dir, {
    kind: "ask", key: "ask:r9", target: "issue-9", ref: { issue: 9, pr: null }, maintainerOnly: true,
    question: "Need input?",
    options: [
      { id: "reply", label: "Reply", needsNote: true, effect: "posts your note" },
      { id: "drop", label: "Give up", effect: "closes work" },
    ],
  });
  env.STUB_GH_LOGIN = "alice";
  const noNote = run("decide", ask.id, "reply");
  assert.equal(noNote.status, 2, noNote.stderr);
  assert.match(noNote.stderr, /needs the answer in --note/);
  assert.equal(decisions.readDecision(dir, ask.id).status, "open");

  // When an open decision has rejection history, decide list surfaces it.
  decisions.decide(dir, stall.id, "retry", { by: "localuser" });
  decisions.reopenDecision(dir, stall.id, "rejected-unauthorized", 2000);
  assert.match(run("decide", "list").stdout, /Last rejected: "retry" by localuser \(rejected-unauthorized\)\./);
});
