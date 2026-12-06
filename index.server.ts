import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  acceptDesign, agentStats, apmSettings, apmView, approvePr, boardIssues, boardPrs, checkCheckouts, checkRepos, commentIssue, confirmRequest, discardRequest, GH_SIGNED_OUT, legacyConfig, listRepos, moveIssue, overseerItems, overseers, prSummary,
  reopenRequest, refreshRequests, repoFormats, repoWorkflows, requestProviders, requestsFeed, retryRequest, reviseRequest, selfApprovePr, statsCheckouts, submitRequest, undoRequest, whoami,
} from "./shared/contracts";
import * as board from "./server/board";
import { readLegacy, readSettings, useStore } from "./server/config";
import { checkRepo, gh, whoami as ghWhoami } from "./server/gh";
import { allWorkflows, clearWorkflowCache, repoWorkflow } from "./server/workflow";
import { clearFormatCache, repoFormats as formatsOf } from "./server/formats";
import { loadImages, saveImages } from "./server/images";
import { createIntake } from "./server/intake";
import { remoteRepo } from "./server/logic";
import { readOverseers } from "./server/overseer";
import { createStats, primaryOf, runBundled } from "./server/stats";
import { createEngineHost, runEngineTick } from "./server/engine-host";
import { connectBoard } from "./server/paseo-connection";

const run = promisify(execFile);
const cache = join(homedir(), ".cache", "apm");

// owner/name of a directory's origin, or null when it is not a git checkout with one.
const remoteOf = async (cwd: string) => {
  try {
    return remoteRepo((await run("git", ["-C", cwd, "remote", "get-url", "origin"])).stdout);
  } catch {
    return null;
  }
};

// Issue and PR titles in one GraphQL request; the numbers are integers, the repository goes in as variables. GitHub
// fails the whole request when one number does not exist (a run's prompt may name any number), so a failed batch is
// asked again one number at a time, and only the unreadable ones go without a title.
async function issueTitles(repo: string, numbers: number[]): Promise<Record<number, string>> {
  if (!numbers.length) return {};
  try {
    return await titleBatch(repo, numbers);
  } catch (e) {
    if (numbers.length === 1) throw e;
    const each = await Promise.all(numbers.map((n) => titleBatch(repo, [n]).catch(() => ({}))));
    return Object.assign({}, ...each);
  }
}
async function titleBatch(repo: string, numbers: number[]): Promise<Record<number, string>> {
  const [owner, name] = repo.split("/");
  const fields = numbers.map((n) => `i${n}: issueOrPullRequest(number: ${Math.trunc(n)}) { ... on Issue { title } ... on PullRequest { title } }`).join(" ");
  const out = JSON.parse(await gh(["api", "graphql", "-f", `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
    "-f", `owner=${owner}`, "-f", `name=${name}`])) as { data?: { repository?: Record<string, { title?: string } | null> } };
  const found = out.data?.repository ?? {};
  return Object.fromEntries(numbers.flatMap((n) => (found[`i${n}`]?.title ? [[n, found[`i${n}`]!.title!]] : [])));
}

export default function contribute(server: PluginServerContext) {
  useStore(server.registerSettings(apmSettings));
  // Board view choices (collapsed lanes), stored apart from the settings the Settings form edits.
  server.registerSettings(apmView);
  // Agent statistics (docs/design.md section 8).
  const stats = createStats({
    settings: readSettings,
    remoteOf,
    primaryOf,
    run: (cwd, window) => runBundled(cwd, window),
    titles: issueTitles,
    closingIssues: async (repo, pr) => {
      const out = await gh(["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--jq", "[.closingIssuesReferences[].number]"]);
      return (JSON.parse(out) as number[]).filter((n) => Number.isInteger(n));
    },
    now: Date.now,
  });
  // New request (docs/design.md section 6).
  const intake = createIntake({
    gh: (args, input) => gh(args, input),
    login: ghWhoami,
    settings: readSettings,
    workflow: async (repo) => (await repoWorkflow(repo)).workflow,
    formats: formatsOf,
    notify: (n) => server.notifications.send(n),
    scratch: async (id) => {
      const dir = join(cache, "requests", id);
      await mkdir(dir, { recursive: true });
      return dir;
    },
    discard: async (id) => {
      await rm(join(cache, "requests", id), { recursive: true, force: true });
      await rm(join(cache, "request-images", id), { recursive: true, force: true });
    },
    saveImages: (id, images) => saveImages(join(cache, "request-images", id), images),
    loadImages: (id) => loadImages(join(cache, "request-images", id)),
    dropImages: (id) => rm(join(cache, "request-images", id), { recursive: true, force: true }),
    remoteOf,
    now: Date.now,
    log: (m) => console.warn(m),
  });
  // The engine (docs/architecture-v2/03 3.5): one per board repository, each tick a child `apm-flow engine tick
  // --paseo`. Finding a repository's checkout needs the Paseo workspaces, through the board's own daemon connection
  // (the server context has no PaseoApi, spike S1).
  let connection: ReturnType<typeof connectBoard> | null = null;
  const paseoApi = async () => (await (connection ??= connectBoard().catch((e) => { connection = null; throw e; }))).api;
  const engines = createEngineHost({
    repos: async () => (await readSettings()).repos,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    tick: (checkout) => runEngineTick(checkout),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    now: Date.now,
    log: (m) => console.warn(m),
  });
  void engines.start();
  // Hook events are hints only (spike S1): an APM run's turn, close or permission request ticks the engines early.
  const isRun = (agent: { metadata?: Record<string, unknown> }) => typeof agent.metadata?.["apm.run"] === "string";
  const stopHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    if (isRun(payload.agent)) engines.nudge();
    await intake.onTurn(paseo, payload);
  });
  const stopClose = server.addHook("agent.close.after", async ({ agent }) => {
    if (isRun(agent)) engines.nudge();
  });
  const stopPermission = server.addHook("agent.permission.before", async ({ agent }) => {
    if (isRun(agent)) engines.nudge();
  });
  server.handle(submitRequest, ({ repo, cwd, text, requestId, images }, { paseo }) => intake.submit(paseo, { repo, cwd, text, requestId, images }));
  server.handle(confirmRequest, ({ requestId }, { paseo }) => intake.confirm(paseo, requestId));
  server.handle(reviseRequest, async ({ requestId, feedback }, { paseo }) => {
    await intake.revise(paseo, requestId, feedback);
    return { ok: true as const };
  });
  server.handle(discardRequest, async ({ requestId }, { paseo }) => {
    await intake.discard(paseo, requestId);
    return { ok: true as const };
  });
  server.handle(retryRequest, async ({ requestId }, { paseo }) => {
    await intake.retry(paseo, requestId);
    return { ok: true as const };
  });
  server.handle(undoRequest, ({ requestId }, { paseo }) => intake.undo(paseo, requestId));
  server.handle(reopenRequest, ({ requestId }, { paseo }) => intake.reopen(paseo, requestId));
  server.handle(requestProviders, ({ provider }, { paseo }) => intake.providers(paseo, provider));
  server.handle(repoFormats, async () => {
    const { repos } = await readSettings();
    clearFormatCache();
    const results = await Promise.allSettled(repos.map(formatsOf));
    return {
      formats: results.map((r, i) => (r.status === "fulfilled"
        ? { repo: repos[i], source: r.value.source, names: r.value.formats.map((f) => f.name), error: r.value.error }
        : { repo: repos[i], source: "kit" as const, names: [], error: `Could not read the issue forms: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}` })),
    };
  });
  server.handle(requestsFeed, (_input, { push, signal, paseo }) => {
    intake.subscribe(paseo, (requests) => void push({ requests }).catch(() => {}), signal);
  });
  server.handle(refreshRequests, async (_input, { paseo }) => {
    await intake.refresh(paseo);
    return { ok: true as const };
  });
  server.handle(whoami, async () => {
    try {
      return { user: await ghWhoami(), error: null };
    } catch (e) {
      // user null with no error means "gh is not signed in"; any other failure is reported as the error.
      const message = (e as Error).message;
      return { user: null, error: message === GH_SIGNED_OUT ? null : message };
    }
  });
  // Every repository must exist and be readable with this gh login before the settings are saved.
  server.handle(checkRepos, async ({ repos, ghUser, ghPath }) => {
    const failed = await Promise.all(repos.map((repo) =>
      gh(["repo", "view", repo, "--json", "name"], undefined, { ghUser, ghPath }).then(() => null, (e: Error) => {
        if (e.message === GH_SIGNED_OUT) throw e;
        return repo;
      })));
    return { missing: failed.filter((r): r is string => !!r) };
  });
  server.handle(legacyConfig, () => readLegacy());
  server.handle(repoWorkflows, async () => {
    const { repos } = await readSettings();
    clearWorkflowCache();
    return { workflows: await allWorkflows(repos) };
  });
  server.handle(listRepos, async () => ({ repos: await board.listRepos() }));
  server.handle(boardIssues, async () => {
    const { items, errors, states, repoStates, blocked, blockedLabels, overseers } = await board.listIssues();
    return { issues: items, errors, states, repoStates, blocked, blockedLabels, overseers };
  });
  server.handle(moveIssue, ({ repo, number, to, reason, needed }) => board.moveIssue(repo, number, to, { reason, needed }));
  server.handle(commentIssue, async ({ repo, number, body, unblock }) => ({
    movedTo: await board.replyBlocked(repo, number, body, !!unblock),
  }));
  server.handle(boardPrs, async () => {
    const { items, errors, overseers } = await board.listPrs();
    return { prs: items, errors, overseers };
  });
  server.handle(approvePr, async ({ repo, number, headSha }) => {
    await board.approvePr(repo, number, headSha);
    return { ok: true as const };
  });
  server.handle(selfApprovePr, async ({ repo, number, headSha }) => {
    await board.selfApprovePr(repo, number, headSha);
    return { ok: true as const };
  });
  server.handle(acceptDesign, async ({ repo, number, headSha }) => {
    await board.acceptDesign(repo, number, headSha);
    return { ok: true as const };
  });
  server.handle(prSummary, ({ repo, number }) => board.summarize(repo, number));
  // Each repository's overseer, from this host's state directory (docs/design.md section 7).
  server.handle(overseers, async () => {
    const { repos } = await readSettings();
    return { overseers: await readOverseers(repos) };
  });
  server.handle(overseerItems, async ({ repo }) => {
    await checkRepo(repo); // only configured repositories, before touching the state directory
    const [o] = await readOverseers([repo]);
    return { open: await board.openDispatched(repo, o.dispatched) };
  });
  server.handle(agentStats, (input, { paseo }) => stats.agentStats(paseo, input));
  server.handle(statsCheckouts, (_input, { paseo }) => stats.checkouts(paseo));
  server.handle(checkCheckouts, ({ checkouts }) => stats.check(checkouts));
  return () => {
    stopHook();
    stopClose();
    stopPermission();
    engines.stop();
    void connection?.then((c) => c.close(), () => {});
  };
}
