// The GitHub commands: `apm-flow pr-assets`, `webhook`, `pr-label`, `issue-state`, `ci`, `audit`, `report`, `notify`,
// `corrections`, `artifacts`, `request` and `review`. bin/cli.mjs dispatches here from its COMMAND_TABLE and passes the
// handler context (the parsed command line, fail, kit, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import { execFileSync } from "node:child_process";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

// Screenshots to the configured asset branch (design 7.3): apm-flow pr-assets push <pr> <file...> [--agent <name>]
export async function prAssets(cli) {
  const { sub, option, positional, fail, print, errPrint } = cli;
  if (sub !== "push") fail("pr-assets push <pr> <file...> [--agent <name>]");
  const { pushPrAssets } = await lib("prassets");
  const [pr, ...files] = positional(2);
  try {
    const { repoAssetBranch } = await lib("config");
    const { statePath } = await lib("state");
    const branch = repoAssetBranch(cli.cwd, statePath(cli.cwd, cli.env));
    const urls = pushPrAssets({ branch, cwd: cli.cwd, pr: Number(pr), files, agent: option("--agent", cli.env.APM_AGENT || "apm"), log: (m) => errPrint(m) });
    return print(urls.join("\n"));
  } catch (e) {
    return fail(e.message);
  }
}

// The maintainer's own gh identity: hooks need admin rights (see workflow/lib/webhook.mjs).
export async function webhook(cli) {
  const { cmd, sub, flag, option, options, fail, usage, print } = cli;
  const [{ repoRoot }, hooks] = await Promise.all([cli.kit(), lib("webhook")]);
  if (sub === "secret") return print(hooks.generateSecret());
  if (sub !== "setup" && sub !== "status") fail(await usage(cmd));
  const given = options("--repo");
  const wgh = hooks.makeWebhookGh(given.length ? cli.cwd : repoRoot());
  const repoList = given.length ? given : [wgh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])];
  const url = option("--url", undefined);
  try {
    if (sub === "setup") {
      const secret = flag("--secret-stdin") ? cli.readStdin().trim() : cli.env.APM_WEBHOOK_SECRET;
      for (const r of repoList) {
        for (const a of hooks.setupHook(wgh, r, { url, secret }).actions) print(`${r}: ${a.action} hook ${a.id} (secret written)`);
      }
      return;
    }
    const reports = repoList.map((r) => hooks.hookStatus(wgh, r, { url }));
    print(flag("--json") ? JSON.stringify(reports, null, 2) : hooks.formatStatus(reports));
    return hooks.statusOk(reports) ? undefined : 1;
  } catch (e) {
    return fail(e.message);
  }
}

export async function prLabel(cli) {
  const { sub, rest, fail, kit, print } = cli;
  const [{ ctx, stateDir, primaryRoot }, { prLabel: setPrLabel }, ident, { listRuns: listEngineRuns }] = await Promise.all([kit(), lib("ops"), lib("identity"), lib("engine/runs")]);
  const { gh, config } = ctx();
  if (!/^\d+$/.test(sub || "") || !rest[0]) fail("pr-label <pr> <state|none>");
  return print(`PR #${sub}: ${setPrLabel(gh, Number(sub), rest[0], config, { worker: ident.blockedWorker(cli.env, () => listEngineRuns(stateDir(primaryRoot(config.root)))) })}`);
}

export async function issueState(cli) {
  const { sub, rest, fail, kit, print } = cli;
  const [{ ctx, repoRoot, configStore, stateDir, primaryRoot }, { issueState: setIssueState }, { heldReason }, ident, { listRuns: listEngineRuns }] = await Promise.all([kit(), lib("ops"), lib("engine/work"), lib("identity"), lib("engine/runs")]);
  const { config, gh } = ctx();
  if (!/^\d+$/.test(sub || "") || !rest[0]) fail("issue-state <issue> <state>");
  return print(`#${sub}: ${setIssueState(gh, Number(sub), rest[0], { held: rest[0] === "Working" ? heldReason(configStore(repoRoot()), gh, config, Number(sub)) : null, worker: ident.blockedWorker(cli.env, () => listEngineRuns(stateDir(primaryRoot(config.root)))) })}`); // a hold or pause refuses the claim
}

// `epic park|release <n> [--json]`: the maintainer's label operation of workflow/lib/epic-park.mjs, also run by the board.
export async function epic(cli) {
  const { sub, rest, flag, fail, kit, print } = cli;
  // Exactly one target, checked before anything loads: a leading `-5 6` is an error, never a park of 6.
  const targets = rest.filter((a) => a !== "--json");
  if (!["park", "release"].includes(sub) || targets.length !== 1 || !/^\d+$/.test(targets[0])) fail("epic park <n> [--json] | epic release <n> [--json]");
  const [{ loadRepoConfig, makeGh, stateDir, primaryRoot, repoRoot }, { setEpicParked }, ident] = await Promise.all([kit(), lib("epic-park"), lib("identity")]);
  let r;
  try {
    const config = loadRepoConfig();
    // The login check and the gh calls run as the same person: the bot token of the environment is dropped for both.
    const env = ident.humanGhEnv(cli.env);
    r = setEpicParked({ gh: makeGh(config.root, { env }), config, issue: Number(targets[0]), parked: sub === "park", env: cli.env, loginOf: () => ident.resolveGhLogin({ cwd: repoRoot(), env: cli.env }), dir: stateDir(primaryRoot(config.root)) });
  } catch (e) {
    return fail(`epic ${sub}: ${e.message}`);
  }
  if (flag("--json")) return print(JSON.stringify(r));
  return print(r.changed ? `#${r.issue}: ${r.parked ? "parked" : "released"}` : `#${r.issue}: already ${r.parked ? "parked" : "released"}, nothing changed`);
}

export async function ci(cli) {
  const { sub, flag, option, fail, kit, print } = cli;
  const [{ ctx }, checks] = await Promise.all([kit(), lib("ci")]);
  const timeout = Number(option("--timeout", "30"));
  const json = flag("--json");
  const head = option("--head", "");
  if (!/^\d+$/.test(sub || "") || !(timeout > 0) || (head && !/^[0-9a-f]{7,40}$/i.test(head))) fail("ci <pr> [--timeout <minutes>] [--head <sha>] [--json]");
  const { gh } = ctx();
  // In the PR branch's own checkout, the commit to gate is this HEAD, which may not be on GitHub yet.
  const git = (...a) => {
    try {
      return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], cwd: cli.cwd, env: cli.env }).trim();
    } catch {
      return "";
    }
  };
  const expect = head ? { sha: head.toLowerCase() } : { sha: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "-q", "HEAD") };
  const v = await checks.waitCi(() => checks.fetchCi(gh, Number(sub), expect.branch === "" ? null : expect), { timeoutMs: timeout * 60_000 });
  print(json ? JSON.stringify(v, null, 2) : checks.formatCi(v));
  return checks.ciExit(v.state);
}

export async function audit(cli) {
  const { flag, kit, print } = cli;
  const [{ ctx, stateDir, primaryRoot }, { audit: runAudit }] = await Promise.all([kit(), lib("ops")]);
  const { config, gh } = ctx();
  return runAudit(config, gh, { dryRun: flag("--dry-run"), fix: flag("--fix"), dir: stateDir(primaryRoot(config.root)) }).forEach((l) => print(l));
}

export async function report(cli) {
  const { cmd, sub, flag, option, fail, usage, kit, readStdin, print } = cli;
  if (["parse", "template"].includes(sub)) {
    const [{ reportCommand: runReport }, envelope] = await Promise.all([lib("report-command"), lib("report")]);
    const { out, code } = await runReport(sub, { kit, envelope, option, flag, fail, readStdin });
    print(out);
    return code;
  }
  if (sub && !sub.startsWith("-")) fail(await usage(cmd));
  const [{ ctx }, { report: statusReport }] = await Promise.all([kit(), lib("notify")]);
  const { config, gh } = ctx();
  const msg = statusReport(config, gh, { force: flag("--force"), dryRun: flag("--dry-run"), env: cli.env });
  return msg && print(msg);
}

export async function notify(cli) {
  const { cmd, sub, flag, option, positional, fail, usage, kit, print } = cli;
  if (!["emit", "log"].includes(sub)) fail(await usage(cmd));
  const [k, { notifyCommand: runNotify }] = await Promise.all([kit(), lib("notify-command")]);
  return runNotify(sub, k, { option, flag, fail, positional }).forEach((line) => print(line));
}

// The branch checked out in `root`, or "" on a detached HEAD.
const currentBranch = (root) => {
  try {
    return execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// corrections and artifacts: the PR body's Corrections table, and the verification artifacts its files need.
export async function prCheck(cli) {
  const { cmd, sub, flag, option, fail, kit, print, errPrint } = cli;
  const [{ repoRoot, repoSlug, makeGh, repoCheckNames, repoExperimentKeys, loadRepoConfig }, { readPrInputs, correctionComments }, artifacts, corrections, coverage, experiment] = await Promise.all([kit(), lib("prbody"), lib("artifacts"), lib("corrections"), lib("plan-coverage"), lib("handover-experiment")]);
  const root = repoRoot(), design = flag("--design");
  let problems;
  try {
    const gh = makeGh(root);
    const bodyFile = option("--body-file", "");
    const { body, files, verification, checks, headRefName } = readPrInputs({ root, gh, sub, bodyFile, base: option("--base", ""), usage: `${cmd} <pr> | ${cmd} --body-file <f> [--base <ref>]${cmd === "artifacts" ? " [--design]" : ""}`, withEntries: cmd === "artifacts" });
    if (cmd === "artifacts") {
      problems = artifacts.missingArtifacts(verification, files, body, { design, checks });
      // The AC coverage check: a failed read of the plan is a warning, never a problem.
      const plan = coverage.readPlanAcIds({ body, gh, loadConfig: () => loadRepoConfig(root) });
      const cov = coverage.coverageProblems({ body, planAcIds: plan.ids, planNote: plan.note });
      problems = [...problems, ...cov.problems];
      cov.warnings.forEach((w) => errPrint(`warning: ${w}`));
    } else {
      const tables = corrections.parseCorrections(body);
      // The handover rules experiment (workflow/spec/context-experiment.md): with the key off, nothing extra is read.
      const config = repoExperimentKeys(root);
      const evidence = config.handoverRulesExperiment !== true || experiment.evidenceRequired(config, repoSlug(root), bodyFile ? currentBranch(root) : headRefName, body);
      problems = corrections.checkCorrections(tables, files, repoCheckNames(root), { evidence });
      const comments = correctionComments(gh, bodyFile ? null : sub);
      if (comments.length) problems.push(...corrections.checkVerifierRows(tables, comments, loadRepoConfig(root)));
    }
  } catch (e) {
    fail(e.message);
  }
  print(problems.length ? problems.join("\n") : "ok");
  return problems.length ? 1 : 0;
}

export async function request(cli) {
  const { sub, flag, option, options, positional, fail, kit, print } = cli;
  const [{ repoRoot, repoSlug, makeGh }, requestCli, skills] = await Promise.all([kit(), lib("request"), lib("skills")]);
  // --upstream files on the kit's repository and needs no local one: outside a repository gh runs in the current directory.
  const rootFor = (upstream) => {
    if (!upstream) return repoRoot();
    try {
      return repoRoot();
    } catch {
      return cli.cwd;
    }
  };
  return requestCli.runRequestCli({ sub, rootFor, kit: { packageRoot: skills.PACKAGE_ROOT, version: skills.VERSION }, flag, option, options, positional, fail, makeGh, repoSlug, log: print, cwd: cli.cwd, env: cli.env });
}

export async function review(cli) {
  const { sub, flag, option, fail, kit, print } = cli;
  if (sub !== "plan") fail("review plan [--base <ref>] [--json]");
  const [{ loadRepoConfig, loadConfig, primaryRoot }, reviews, agy] = await Promise.all([kit(), lib("review"), lib("agysettings")]);
  const config = loadRepoConfig();
  const base = option("--base", reviews.defaultBase(config.root));
  // A headless agy reviewer gets the repository's read-only rules for this checkout, filled in from
  // the primary checkout's config, not the branch's.
  let slices;
  try {
    const primary = loadConfig(primaryRoot(config.root));
    slices = reviews.plan(config, reviews.changedFiles(config.root, base), { base, settingsFor: (p) => agy.settingsFor(primary, p, "reviewer", config.root) });
  } catch (e) {
    fail(e.message);
  }
  return print(flag("--json") ? JSON.stringify({ base, slices }, null, 2) : reviews.formatPlan(slices));
}
