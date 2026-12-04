import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { environment, FEEDBACK_LABELS, feedbackIssue, fileFeedback, kitRepo } from "../workflow/lib/feedback.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

test("feedback: the kit repository comes from package.json, or APM_FEEDBACK_REPO", () => {
  for (const repository of ["github:acme/widgets", "acme/widgets", "https://github.com/acme/widgets", "git+https://github.com/acme/widgets.git", { type: "git", url: "git@github.com:acme/widgets.git" }]) {
    assert.equal(kitRepo({ repository }, {}), "acme/widgets", JSON.stringify(repository));
  }
  assert.equal(kitRepo({ repository: "github:acme/widgets" }, { APM_FEEDBACK_REPO: "octocat/fork" }), "octocat/fork");
  assert.throws(() => kitRepo({}, {}), /repository is unknown/);
  assert.throws(() => kitRepo({}, { APM_FEEDBACK_REPO: "not a slug" }), /owner\/repo/);
  // The shipped package.json names a repository, so an installed CLI always knows where to file.
  assert.match(kitRepo(JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")), {}), /^[\w.-]+\/[\w.-]+$/);
});

test("feedback: the issue has the form's heading, versions only, and lands in Triage", () => {
  const env = environment("9.9.9");
  assert.equal(env[0], "apm-flow 9.9.9");
  const issue = feedbackIssue({ kind: "bug", title: "  doctor hangs ", text: "it hangs\n", env });
  assert.equal(issue.title, "doctor hangs");
  assert.deepEqual(issue.labels, FEEDBACK_LABELS);
  assert.match(issue.body, /^### What happened\n\nit hangs\n\n### Environment\n\n- apm-flow 9\.9\.9\n- Node v/);
  assert.match(issue.body, /Filed with `apm-flow feedback bug`/);
  // No path or user name of the machine it runs on.
  assert.ok(!issue.body.includes(os.homedir()), "home directory leaked");
  assert.ok(!issue.body.includes(process.cwd()), "working directory leaked");
  const bare = feedbackIssue({ kind: "feature", title: "t", text: "x", env: null });
  assert.match(bare.body, /^### What you want\n\nx\n\n<sub>/);
  assert.ok(!bare.body.includes("Environment"));
  assert.throws(() => feedbackIssue({ kind: "praise", title: "t", text: "x" }), /kind is one of/);
  assert.throws(() => feedbackIssue({ kind: "bug", title: " ", text: "x" }), /--title/);
  assert.throws(() => feedbackIssue({ kind: "bug", title: "t", text: "\n" }), /what happened/);
});

test("feedback: filed through the REST API on the kit repository", () => {
  let seen;
  const url = fileFeedback("acme/widgets", { title: "t", body: "@not-a-file", labels: ["Triage"], type: null }, (args) => {
    seen = args;
    return "https://github.com/acme/widgets/issues/7";
  });
  assert.equal(url, "https://github.com/acme/widgets/issues/7");
  assert.deepEqual(seen, ["api", "-X", "POST", "repos/acme/widgets/issues", "-f", "title=t", "-f", "body=@not-a-file", "-f", "labels[]=Triage", "--jq", ".html_url"]);
});

// A stub gh that records its arguments, one per line, and answers with an issue URL.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-feedback-"));
const log = path.join(bin, "calls.txt");
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(log)}; done\necho https://github.com/acme/widgets/issues/7\n`, { mode: 0o755 });
// Runs outside any git repository: feedback needs no .github/apm.yml.
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-feedback-cwd-"));
const cli = (args, input) => {
  fs.rmSync(log, { force: true });
  const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "feedback", ...args], {
    cwd: outside,
    input,
    encoding: "utf8",
    env: { ...process.env, APM_FEEDBACK_REPO: "acme/widgets", PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [] };
};

test("cli feedback: files on the kit repository from any directory", () => {
  const r = cli(["bug", "--title", "doctor hangs", "it", "hangs"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "filed https://github.com/acme/widgets/issues/7");
  assert.equal(r.calls[3], "repos/acme/widgets/issues");
  assert.ok(r.calls.includes("title=doctor hangs"));
  assert.ok(r.calls.includes("labels[]=Triage"));
  assert.match(r.calls.find((a) => a.startsWith("body=")), /^body=### What happened/);
});

test("cli feedback: options before the kind, body from stdin, --no-env", () => {
  const r = cli(["--title", "more rounds", "--no-env", "feature", "--body-file", "-"], "three is too few\n");
  assert.equal(r.status, 0, r.stderr);
  // The stub's log drops blank lines, so lines follow each other here.
  const body = r.calls.slice(r.calls.findIndex((a) => a.startsWith("body="))).join("\n");
  assert.match(body, /^body=### What you want\nthree is too few\n<sub>/);
  assert.ok(!body.includes("Environment"));
});

test("cli feedback: --dry-run prints the issue and calls nothing", () => {
  const r = cli(["feedback", "--title", "nice", "--dry-run", "--", "-- works well"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, []);
  assert.match(r.stdout, /^repository: acme\/widgets\ntitle: nice\nlabels: Triage\n\n### Feedback\n\n-- works well/);
  assert.match(r.stdout, /dry run: nothing was filed/);
});

test("cli feedback: usage errors exit 2 and send nothing", () => {
  for (const args of [["praise", "--title", "t", "x"], ["toString", "--title", "t", "x"], ["bug", "x"], ["bug", "--title", "t"], ["bug", "--title", "t", "--label", "x", "y"]]) {
    const r = cli(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
  }
});

test("cli feedback: an option never takes a flag as its value, so --dry-run is never lost", () => {
  for (const args of [["bug", "--title", "--dry-run", "x"], ["bug", "--title", "t", "--body-file", "--dry-run", "x"], ["bug", "x", "--title"], ["bug", "--title", "--", "x"]]) {
    const r = cli(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /--(title|body-file) needs a value/, args.join(" "));
    assert.deepEqual(r.calls, [], args.join(" "));
  }
});

test("cli feedback: an unreadable --body-file is a usage error before any gh call", () => {
  const r = cli(["bug", "--title", "t", "--body-file", path.join(outside, "missing.md")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot read --body-file .*missing\.md: ENOENT/);
  assert.deepEqual(r.calls, []);
});

test("cli feedback: a gh failure prints gh's own error, never the command line with the body", () => {
  const failing = fs.mkdtempSync(path.join(os.tmpdir(), "apm-feedback-fail-"));
  const run = (script) => {
    fs.writeFileSync(path.join(failing, "gh"), script, { mode: 0o755 });
    return spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "feedback", "bug", "--title", "t", "SECRETBODY"], {
      cwd: outside,
      encoding: "utf8",
      env: { ...process.env, APM_FEEDBACK_REPO: "acme/widgets", PATH: `${failing}${path.delimiter}${process.env.PATH}` },
    });
  };
  const loud = run("#!/bin/sh\necho 'HTTP 401: Bad credentials' >&2\nexit 1\n");
  assert.equal(loud.status, 1);
  assert.match(loud.stderr, /could not file the issue on acme\/widgets: HTTP 401: Bad credentials/);
  const quiet = run("#!/bin/sh\nexit 4\n");
  assert.equal(quiet.status, 1);
  assert.match(quiet.stderr, /gh exited with status 4/);
  for (const r of [loud, quiet]) assert.ok(!r.stderr.includes("SECRETBODY") && !r.stderr.includes("body="), r.stderr);
});

test("feedback: bug and feature ask for their issue type, and file without it when the repository refuses", () => {
  assert.equal(feedbackIssue({ kind: "bug", title: "t", text: "x" }).type, "Bug");
  assert.equal(feedbackIssue({ kind: "feature", title: "t", text: "x" }).type, "Feature");
  assert.equal(feedbackIssue({ kind: "feedback", title: "t", text: "x" }).type, null);
  const calls = [];
  const url = fileFeedback("acme/widgets", { title: "t", body: "b", labels: ["Triage"], type: "Bug" }, (args) => {
    calls.push(args);
    if (args.includes("type=Bug")) throw new Error("HTTP 422");
    return "https://github.com/acme/widgets/issues/8";
  });
  assert.equal(url, "https://github.com/acme/widgets/issues/8");
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].includes("type=Bug"));
  const once = [];
  fileFeedback("acme/widgets", { title: "t", body: "b", labels: [], type: "Feature" }, (args) => (once.push(args), "u"));
  assert.equal(once.length, 1);
  assert.ok(once[0].includes("type=Feature"));
  // Any other failure is not retried: the first call may have filed it.
  let tries = 0;
  assert.throws(() => fileFeedback("acme/widgets", { title: "t", body: "b", labels: [], type: "Bug" }, () => {
    tries++;
    throw new Error("HTTP 502");
  }), /HTTP 502/);
  assert.equal(tries, 1);
});
