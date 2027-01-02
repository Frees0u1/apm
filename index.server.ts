import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  aboutView, acceptDesign, agentEva, agentStats, supervisorSummary,docsList, docsRead, apmSettings, apmView, approvePr, requestChangesPr, boardChanges, boardIssues, boardIssuePreview, boardPrs, boardPrPreview, checkCheckouts, checkRepos, ghAccounts, commentIssue, clearRequest, confirmRequest, discardRequest, GH_SIGNED_OUT, legacyConfig, listRepos, moveIssue, prImage, prSummary,
  reopenRequest, refreshRequests, repoFormats, repoWorkflows, requestProviders, requestsFeed, retryRequest, reviseRequest, selfApprovePr, setRequestType, statsCheckouts, submitRequest, toggleManual, undoRequest, whoami,
  sidebarSummary, machineFeed, machineDecide, machineDiscuss, machineProviderPause, machineProfileUse, machineQuotaSet, configExplain, configGet, configKeys, decideRpc, discussDecision, discussCard, engineStatus, engineTickNow, forYouFeed, grantRevoke, inbox, nonBlockingSet, permissionEntryAdd, permissionEntryEdit, permissionEntryRemove, permissionMatch, permissionReplay, permissionsGet, notifyLog, outboxList, overrideAdd, supervisorStart, supervisorBindClaim, supervisorMode, permissionRespond, profileDiff, profileExport, profileNew, profileSave,
  profileUse, settingsSave, providerPause, quotaHistory, runCancel, lineAt, lineBrief, lineChanged, hostSample, runGet, runHandoff, mergedPage, runRetry, runsFeed, runsPage, attentionPage, runtimeExtend, runtimeFeed, runtimeRelease, followUpAdd, followUpSchedule, followUpReport, followUpReports, followUpRemove, followUpSeen, startWork, workClose, workHandback, workHandbackCheck, workHandoff, workPause, workResume, webhookNewSecret, webhookStatus, preferencesGet, preferencesSet, liveUpdatesNeedsRepair,
} from "./shared/contracts";
import { followUpEdit, followUpGet, followUpRewrite } from "./shared/follow-up-edit-rpc";
import { createFollowUpRewrite } from "./server/follow-up-rewrite";
import { followUpMissingGet, followUpMissingAnswer } from "./shared/follow-up-missing-rpc";
import { readPreferences, readTimeZone, writePreferences } from "./server/preferences.mjs";
import * as board from "./server/board";
import { readLegacy, readSettings, useStore } from "./server/config";
import { epicPark } from "./shared/epic-park";
import { setEpicParked } from "./server/epic-park";
import { cachedLogin, checkRepo, gh, listAccounts, whoami as ghWhoami } from "./server/gh";
import { valueAt } from "./shared/panel-settings";
import { forgetWorkflow, readWorkflows, repoWorkflow, withEffectiveLanguage, withEffectiveLanguages } from "./server/workflow";
import { clearFormatCache, forgetFormats, repoFormats as formatsOf } from "./server/formats";
import { forgetRemoved } from "./server/forget-repo";
import { loadImages, saveImages } from "./server/images";
import { createIntake } from "./server/intake";
import { createDiscussion } from "./server/discussion";
import { boardStateFingerprint, engineRecordsOf, forgetRepo as forgetAgents, mergedLocalOf, repoAgents, repoSnapshot } from "./server/agents";
import { createBoardHooks } from "./server/board-hooks";
import { ignore } from "./shared/ignore.mjs";
import { remoteRepo } from "./server/logic";
import { createDocs } from "./server/docs";
import { createStats, fileSavedReads, locateEngineCli, primaryOf, readRepoRegistry, runBundled, runEva } from "./server/stats";
import { createApmWorker, installedVersionOf } from "./server/apm-worker";
import { createEngineHost, LIVE_SNAPSHOT_MAX_AGE_SEC, readOnDiskVersion, runCli, runEngineBroker, runEngineTick } from "./server/engine-host";
import { createApm, feedHandler, sidebarHandler, type Part } from "./server/apm";
import { createHostSampler, systemHost } from "./server/host-sample";
import { createMachine, machineHandler } from "./server/machine";
import { boardChangesHandler, requestsFeedHandler, type BoardChange } from "./server/feeds";
import { createLineReader, fsLineDeps } from "./server/line";
import { connectBoard } from "./server/paseo-connection";
import { discussionHomeDir, stateDirOf } from "./server/apm-paths.mjs";
import { draftRequestSpec, ensureDraftWorkspace } from "./server/paseo-workspace.mjs";
import { createWebhook, newWebhookSecret } from "./server/webhook";
import { rpcTimings } from "./server/rpc-timings";
import { recordTabOpen } from "./server/tab-opens";
import { tabOpenRecord } from "./shared/tab-open-contract";
import { settingsRpc } from "@getpaseo/plugin";
import { createWebBoard, type WebHandler, type WebHandlerDef, type WebSettingsStore } from "./server/web-board";
import { webBuilder } from "./server/web-build";
import { createNotices } from "./server/notices";
import { buildAbout } from "./server/about";

const run = promisify(execFile);
const cache = join(homedir(), ".cache", "apm");
const pluginVersion = readOnDiskVersion();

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
    const each = await Promise.all(numbers.map((n) => titleBatch(repo, [n]).catch((err) => { ignore("title read failed for one item; it has no title", err); return {}; })));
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
  const settingsStore = server.registerSettings(apmSettings);
  useStore(settingsStore);
  board.warmListReads();
  // Board view choices (the selected repository), stored apart from the settings the Settings form edits.
  const viewStore = server.registerSettings(apmView);
  // Every handler is recorded here as well as given to Paseo, so the web board server (server/web-board.ts) calls the
  // same handlers a plugin surface calls.
  const registry = new Map<string, WebHandler>();
  // A request handler is timed for the tab open log (server/rpc-timings.ts). A feed (a def with `event`) stays open: not timed.
  const handle = ((def: WebHandlerDef, rawFn: WebHandler["fn"]) => {
    const fn = def.event ? rawFn : rpcTimings.time(def.name, rawFn);
    registry.set(def.name, { def, fn });
    (server.handle as (d: WebHandlerDef, f: WebHandler["fn"]) => void)(def, fn);
  }) as PluginServerContext["handle"];
  // Warm `engine serve --stdio` worker per checkout for poll reads (live panel, merge queue, run pages, config view,
  // supervisor summary); a failed worker or unknown op falls back to one `runCli` run. Writes stay on `cli`.
  const worker = createApmWorker({
    spawn: (bin, args, opts) => spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] }),
    locate: () => locateEngineCli(),
    versionAt: installedVersionOf,
    fallback: async (checkout, args) => (await runCli(checkout, args)).stdout,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log: (m) => console.warn(m),
  });
  // Agent statistics (docs/design.md section 8).
  const stats = createStats({
    settings: readSettings,
    remoteOf,
    primaryOf,
    registry: () => readRepoRegistry(),
    run: (cwd, window, bounds) => runBundled(cwd, window, undefined, bounds),
    eva: (cwd, bounds) => runEva(cwd, bounds),
    supervisor: (cwd, sinceIso) => worker.read(cwd, "supervisor-summary", { since: sinceIso }),
    titles: issueTitles,
    closingIssues: async (repo, pr) => {
      const out = await gh(["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--jq", "[.closingIssuesReferences[].number]"]);
      return (JSON.parse(out) as number[]).filter((n) => Number.isInteger(n));
    },
    now: Date.now,
    timeZone: () => readTimeZone(process.env).timeZone,
    saved: fileSavedReads(),
  });
  const lightModels = (() => {
    let cached: Map<string, { model: string; thinking: string | null }> | null = null;
    return async () => {
      if (cached) return cached;
      try {
        const { stdout } = await runCli(cache, ["model", "--light"]);
        const parsed = JSON.parse(stdout) as { lights?: { provider: string; model: string; thinking: string | null }[] };
        cached = new Map((parsed.lights ?? []).map((x) => [x.provider, { model: x.model, thinking: x.thinking }]));
        return cached;
      } catch (e) {
        ignore("falls back to provider default model when the bundled CLI is unavailable", e);
        return new Map();
      }
    };
  })();
  // The board's own daemon connection (the server context has no PaseoApi outside handlers, and no daemon client for
  // project management). Shared by the engine host (checkout lookup) and New request (`APM/draft-request` workspace).
  let connection: ReturnType<typeof connectBoard> | null = null;
  const paseoConn = () => (connection ??= connectBoard().catch((e) => { connection = null; throw e; }));
  const paseoApi = async () => (await paseoConn()).api;
  // The effective submit.language (repository default, profile or runtime override) from the config view of the checkout.
  // A repository with no checkout or a failed read throws here; withEffectiveLanguage then keeps the repository value.
  const effectiveLanguage = async (repo: string) => valueAt((await apm.config(repo)).config, "submit.language") as string | undefined;
  // New request (docs/design.md section 6).
  const intake = createIntake({
    gh: (args, input) => gh(args, input),
    login: ghWhoami,
    settings: readSettings,
    workflow: async (repo) => (await withEffectiveLanguage(await repoWorkflow(repo), effectiveLanguage)).workflow,
    formats: formatsOf,
    notify: (n) => server.notifications.send(n),
    draftWorkspace: async (repo) => {
      const { api, client } = await paseoConn();
      return ensureDraftWorkspace({ api, client, log: (m) => console.warn(m) }, draftRequestSpec(stateDirOf(repo), repo), repo);
    },
    discard: (id) => rm(join(cache, "request-images", id), { recursive: true, force: true }),
    saveImages: (id, images) => saveImages(join(cache, "request-images", id), images),
    loadImages: (id) => loadImages(join(cache, "request-images", id)),
    dropImages: (id) => rm(join(cache, "request-images", id), { recursive: true, force: true }),
    lightModels,
    remoteOf,
    now: Date.now,
    log: (m) => console.warn(m),
  });
  // The engine (docs/architecture-v2/03 3.5): one per board repository, each tick a child `apm-flow engine tick
  // --paseo`. Finding a repository's checkout needs the Paseo workspaces, through the board's own daemon connection
  // (the server context has no PaseoApi, spike S1).
  let webhookLive = (_repo: string) => false;
  let webhookNeedsRepair = () => false;
  let onEngineTick = (_repo: string) => {};
  const engines = createEngineHost({
    repos: async () => (await readSettings()).repos,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    tick: (checkout, opts) => runEngineTick(checkout, null, opts),
    broker: (checkout) => runEngineBroker(checkout, null),
    // Verified deliveries that work: the listener is up, this repository has had a delivery and the webhook does not need repair.
    snapshotMaxAgeSec: (repo) => (webhookLive(repo) && !webhookNeedsRepair() ? LIVE_SNAPSHOT_MAX_AGE_SEC : 0),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    now: Date.now,
    log: (m) => console.warn(m),
    onTick: (repo) => onEngineTick(repo),
    pluginVersion,
    expectedVersion: readOnDiskVersion,
  });
  void engines.start();
  // GitHub webhooks: a burst of deliveries for a board repository nudges only that repository's engine (forcing a
  // fresh snapshot) and tells every open board to refetch the lists those events can change. While listening, a repository
  // that has had a verified delivery gets routine 30 s ticks that reuse the cached snapshot up to 2 min.
  const watchers = new Set<(event: BoardChange) => void>();
  let version = 0;
  const notifyBoard = (repo: string | null, events: string[]) => {
    version++;
    // Read live at fire time: the listener may have stopped inside the coalescing window, and a stuck live flag
    // would slow the board to 10-minute polling with no deliveries coming.
    for (const fn of watchers) fn({ version, live: webhook.status().listening, repo, events });
  };
  // Opt-in push notifications (docs/board.md): each burst triggers one fresh read, compared with the last.
  const notifyOn = async () => webhook.status().listening && (await readSettings()).webhook.notify;
  const notices = createNotices({
    enabled: notifyOn,
    read: board.noticeSnapshot,
    merged: board.prMerged,
    // The kit records the notice (log, per-event channel, merge key) in the repository checkout; the board delivers the push.
    record: async (repo, n) => {
      const checkout = await stats.checkout(await paseoApi(), repo);
      if (!checkout) throw new Error(`no checkout for ${repo}`);
      const args = ["notify", "emit", n.event, "--vars", JSON.stringify(n.vars), "--ref", `${n.ref.kind}:${n.ref.number}`, "--key", n.key, "--json"];
      return JSON.parse((await runCli(checkout, args)).stdout) as { channel: string | null; title: string; message: string };
    },
    notify: (n) => server.notifications.send(n),
    language: () => readPreferences(process.env).language ?? "en",
    log: (m) => console.warn(m),
    now: Date.now,
    wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  });
  const webhook = createWebhook({
    settings: readSettings,
    onChange: (repo, events, opts) => {
      void notices.onChange(repo).catch((e) => console.warn(`notices ${repo}: ${(e as Error).message}`));
      engines.nudge(repo, { refreshGithub: true, signal: opts?.signal });
      notifyBoard(repo, events);
    },
    now: Date.now,
    log: (m) => console.warn(m),
  });
  webhookLive = (repo) => webhook.liveFor(repo);
  webhookNeedsRepair = () => liveUpdatesNeedsRepair(webhook.status());
  void webhook.apply();
  // The web board (docs/board.md "Web server"): the browser reads the stores through the plugin's own settings API; a
  // write goes through the daemon like a plugin surface's write, so revisions and validation stay Paseo's.
  const webStore = (id: string, store: { read: WebSettingsStore["read"]; subscribe: WebSettingsStore["subscribe"] }, locked?: string): WebSettingsStore => ({
    locked,
    read: () => store.read(),
    subscribe: (fn) => store.subscribe(fn),
    write: async (revision, values) => {
      const { client } = await paseoConn();
      return (await client.invokePluginRpc("apm", settingsRpc(id).write.name, { revision, values })) as Awaited<ReturnType<WebSettingsStore["write"]>>;
    },
  });
  // The page is built into the plugin cache folder when web.enabled turns on, and served from there.
  const webDir = join(cache, "web");
  const webBoard = createWebBoard({
    settings: readSettings,
    handlers: () => registry,
    stores: { apm: webStore("apm", settingsStore, "web"), "apm-view": webStore("apm-view", viewStore) },
    paseo: async () => (await paseoConn()).api,
    staticDir: webDir,
    build: webBuilder(webDir),
    log: (m) => console.warn(m),
  });
  void webBoard.apply();
  const stopWebSettings = settingsStore.subscribe(() => void webBoard.apply());
  const stopSettings = settingsStore.subscribe(() => void webhook.apply().then(async () => {
    if (!(await notifyOn())) notices.clear();
    for (const fn of watchers) fn({ version, live: webhook.status().listening, repo: null, events: [] });
  }));
  // The APM status panel (docs/architecture-v2/06): reads and writes through the engine's apm-flow in the checkout.
  // One worker per configured repository with a checkout on this host, from board server start until it stops: a board
  // that opens after a pause reads warm. A settings change adds the worker of a new repository and ends a removed one's.
  const warmWorkers = async () => {
    const api = await paseoApi();
    const checkouts = await Promise.all((await readSettings()).repos.map((repo) => stats.checkout(api, repo)));
    await worker.warm(checkouts.filter((c): c is string => !!c));
  };
  const warmFailed = (e: unknown) => console.warn(`apm worker: warm failed: ${(e as Error).message}`);
  // One warm at a time, so a settings list read earlier is never applied after a newer one.
  let warming: Promise<void> = Promise.resolve();
  const warmNow = () => { warming = warming.then(warmWorkers).catch(warmFailed); };
  warmNow();
  const stopWarm = settingsStore.subscribe(warmNow);
  const apm = createApm({
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    host: (repo) => engines.status().find((r) => r.repo === repo) ?? null,
    cli: async (checkout, args) => (await runCli(checkout, args)).stdout,
    read: (checkout, op, args) => worker.read(checkout, op, args),
    checkRepo,
    gh,
    login: ghWhoami,
    nudge: (repo, opts) => engines.nudge(repo, opts),
    language: () => readPreferences(process.env).language,
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    // The Agents line folds the activity projection here; the CLI only answers when there is no usable projection.
    line: createLineReader(fsLineDeps(
      async (repo, args) => {
        const checkout = await stats.checkout(await paseoApi(), repo);
        if (!checkout) throw new Error(`No checkout of ${repo} on this host.`);
        return JSON.parse((await runCli(checkout, args)).stdout);
      },
      (m) => console.warn(m),
    )),
    // The For you model's PR list: the board's own list read for that repository, and the engine records on this host.
    prs: async (repo) => (await board.listPrs(false, repo)).items,
    records: (repo) => engineRecordsOf(repo),
    mergedLocal: (repo, days) => mergedLocalOf(repo, days),
    mergedPriorities: async (repo) => (await repoWorkflow(repo)).workflow.labels.filter((l) => l.group === "priority").map((l) => l.name),
  });
  const machine = createMachine({
    repos: async () => (await readSettings()).repos,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    host: (repo) => engines.status().find((r) => r.repo === repo) ?? null,
    readStatus: (repo, fresh) => apm.read(repo, "status", fresh),
    readInbox: (repo, fresh) => apm.read(repo, "inbox", fresh),
    readRuntime: (repo, fresh) => apm.read(repo, "runtime", fresh),
    decide: (repo, id, option, note, pattern) => apm.decide(repo, id, option, note, pattern),
    pause: (repo, opts) => apm.pause(repo, opts),
    release: (repo, id) => apm.release(repo, id),
    cli: async (checkout, args) => (await runCli(checkout, args)).stdout,
    login: ghWhoami,
    changed: (repo) => apm.changed(repo),
    nudge: (repo, opts) => engines.nudge(repo, opts),
    pluginVersion,
    onDiskPluginVersion: readOnDiskVersion,
    cliVersion: async () => {
      const bin = await locateEngineCli();
      return bin ? installedVersionOf(bin) : null;
    },
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  // A board change (a webhook burst, a new board state after a tick) reads the For you PR list again.
  watchers.add((e) => { if (e.repo) apm.prsChanged(e.repo); });
  const hooks = createBoardHooks({
    repos: async () => (await readSettings()).repos,
    supervisorOf: (repo) => repoAgents(repo).supervisor,
    fingerprint: boardStateFingerprint,
    apmChanged: (repo) => { apm.changed(repo); machine.changed(); },
    lineTicked: apm.lineTicked,
    notifyBoard,
    nudge: (repo, opts) => engines.nudge(repo, opts),
    brokerNow: (repo) => engines.brokerNow(repo),
  });
  onEngineTick = hooks.onTick;
  // A repository removed from the settings leaves no key in any per-repo map. The last list is kept here; one change at a time.
  let knownRepos: Promise<string[]> = readSettings().then((s) => s.repos, (e: Error) => {
    console.warn(`forget removed repos: ${e.message}`);
    return [];
  });
  const forgetters = [apm.forgetRepo, forgetAgents, forgetWorkflow, forgetFormats, intake.forgetRepo, hooks.forgetRepo];
  const stopForget = settingsStore.subscribe(() => {
    knownRepos = knownRepos.then(async (prev) => {
      try {
        const next = (await readSettings()).repos;
        forgetRemoved(prev, next, forgetters);
        machine.changed();
        return next;
      } catch (e) {
        console.warn(`forget removed repos: ${(e as Error).message}`);
        return prev;
      }
    });
  });
  // A feed that cannot start rejects its handler, so the subscriber hears the error and the hook retries.
  const watchPart = (part: Part) =>
    feedHandler<{ repo: string; compact?: boolean; delta?: boolean }, unknown>(({ repo, compact, delta }, push, signal) =>
      apm.watch(repo, part, push, signal, { compact: compact === true, delta: delta === true }));
  handle(engineStatus, watchPart("status"));
  handle(inbox, watchPart("inbox"));
  handle(runsFeed, watchPart("runs"));
  handle(runtimeFeed, watchPart("runtime"));
  handle(forYouFeed, feedHandler(({ repo, compact, delta }: { repo: string; compact?: boolean; delta?: boolean }, push, signal) => apm.watchForYou(repo, push, signal, { compact: compact === true, delta: delta === true })));
  handle(sidebarSummary, sidebarHandler(async () => (await readSettings()).repos, apm.watchSidebar));
  handle(machineFeed, machineHandler(machine.watch));
  handle(machineDecide, (input) => machine.decide(input));
  handle(machineProviderPause, (input) => machine.pause(input));
  handle(machineProfileUse, (input) => machine.profileUse(input));
  handle(machineQuotaSet, (input) => machine.quotaSet(input));
  handle(configGet, ({ repo }) => apm.config(repo));
  handle(configKeys, ({ repo }) => apm.keys(repo));
  handle(permissionsGet, ({ repo }) => apm.permissions(repo));
  handle(configExplain, ({ repo, key }) => apm.explain(repo, key));
  handle(notifyLog, ({ repo }) => apm.notifyLog(repo));
  handle(tabOpenRecord, ({ repo, record }) => { recordTabOpen(repo, record); return { ok: true as const }; });
  handle(outboxList, ({ repo }) => apm.outboxList(repo));
  handle(quotaHistory, ({ repo, provider }) => (repo ? apm.quotaHistory(repo, provider) : machine.quotaHistory(provider)));
  handle(runGet,({ repo, run }) => apm.run(repo, run));
  handle(mergedPage, ({ repo, before, exclude }) => apm.mergedPage(repo, before, exclude));
  handle(runsPage,({ repo, before }) => apm.runsPage(repo, before));
  handle(attentionPage, ({ repo, before, limit }) => apm.attentionPage(repo, before, limit));
  handle(lineChanged, feedHandler(({ repo }: { repo: string }, push, signal) => apm.watchLine(repo, push, signal)));
  const hostSampler = createHostSampler({
    ...systemHost(),
    checkRepo,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  handle(hostSample, feedHandler(({ repo }: { repo: string }, push, signal) => hostSampler.watch(repo, push, signal)));
  handle(lineAt, ({ repo }) => apm.lineAt(repo));
  handle(lineBrief, ({ repo, issue }) => apm.lineBrief(repo, issue));
  handle(profileDiff, ({ repo, a, b }) => apm.diff(repo, a, b));
  handle(profileExport, ({ repo, name }) => apm.exportProfile(repo, name));
  const discussion = createDiscussion({
    machineDecision: (key) => machine.decisionOf(key),
    machineHome: () => discussionHomeDir(),
    checkRepo,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    read: async (repo) => {
      const r = await apm.read(repo, "inbox");
      return { checkout: r.checkout, panel: r.panel ? { decisions: r.panel.decisions ?? [] } : null, error: r.error };
    },
    settings: readSettings,
    lightModels,
    snapshot: repoSnapshot,
    titles: issueTitles,
    forYou: (repo) => apm.forYouNow(repo),
    explain: async (repo, role, command) => JSON.stringify((await apm.readOnly(repo, ["permissions", "explain", role, command, "--json"])).json, null, 2),
    missing: async (repo, followUp) => (await apm.followUpMissingGet(repo, followUp)).items,
  });
  const followUpRewriter = createFollowUpRewrite({
    checkRepo,
    checkoutOf: async (repo) => stats.checkout(await paseoApi(), repo),
    settings: readSettings,
    lightModels,
    reports: (repo, id) => apm.followUpReports(repo, id),
    missing: (repo, id) => apm.followUpMissingGet(repo, id),
    log: (m) => console.warn(m),
  });
  handle(followUpRewrite, ({ repo, id, instruction, question, hints, fromMissing }, { paseo }) => followUpRewriter.rewrite(paseo, { repo, id, instruction, question, hints, fromMissing }));
  handle(decideRpc, ({ repo, id, option, note, pattern }) => apm.decide(repo, id, option, note, pattern));
  handle(discussDecision, ({ repo, id }, { paseo }) => discussion.start(paseo, repo, id));
  handle(discussCard, ({ repo, kind, key }, { paseo }) => discussion.startCard(paseo, repo, kind, key));
  handle(machineDiscuss, ({ key }, { paseo }) => discussion.startMachine(paseo, key));
  handle(permissionRespond, ({ repo, run, request, answer, answers, note, draft, shown, pattern, decision, role, scope }) => apm.permission(repo, run, request, answer, answers, note, draft, shown, { pattern, decision, role, scope }));
  handle(permissionMatch, ({ repo, ...m }) => apm.permissionMatch(repo, m));
  handle(runRetry, ({ repo, run }) => apm.retry(repo, run));
  handle(runCancel, ({ repo, run }) => apm.cancel(repo, run));
  handle(runHandoff, ({ repo, run, to }) => apm.handoff(repo, run, to));
  handle(providerPause, ({ repo, provider, pause, now, reason, restartStopped, dropRuns }) => apm.pause(repo, { provider, pause, now, reason, restartStopped, dropRuns }));
  handle(engineTickNow, ({ repo }) => apm.tickNow(repo));
  handle(startWork, ({ repo, issue }) => apm.startWork(repo, issue));
  handle(workPause, ({ repo, issue, reason }) => apm.pauseWork(repo, issue, reason));
  handle(workHandoff, ({ repo, issue, to }) => apm.handoffIssue(repo, issue, to));
  handle(followUpAdd, ({ repo, title, question, subject, at, days, try: tryNow }) => apm.followUpAdd(repo, { title, question, subject, at, days, try: tryNow }));
  handle(followUpSchedule, (input) => apm.followUpSchedule(input.repo, input.id, "on" in input ? { on: input.on } : { at: input.at, days: input.days }));
  handle(followUpReport, ({ repo, id, try: tryNow }) => apm.followUpReport(repo, id, tryNow));
  handle(followUpReports, ({ repo, id }) => apm.followUpReports(repo, id));
  handle(followUpRemove, ({ repo, id }) => apm.followUpRemove(repo, id));
  handle(followUpGet, ({ repo, id }) => apm.followUpGet(repo, id));
  handle(followUpMissingGet, ({ repo, id }) => apm.followUpMissingGet(repo, id));
  handle(followUpMissingAnswer, (input) => apm.followUpMissingAnswer(input));
  handle(followUpEdit, ({ repo, id, title, question, subject, hints, until }) => apm.followUpEdit(repo, id, { title, question, subject, hints, until }));
  handle(followUpSeen,({ repo, id, at }) => apm.followUpSeen(repo, id, at));
  handle(epicPark, ({ repo, number, parked }) => setEpicParked({
    checkRepo,
    checkoutOf: async (r) => stats.checkout(await paseoApi(), r),
    remoteOf,
    cli: async (checkout, args) => (await runCli(checkout, args)).stdout,
    nudge: (r, opts) => engines.nudge(r, opts),
  }, repo, number, parked));
  handle(workResume,({ repo, issue }) => apm.resumeWork(repo, issue));
  handle(workClose, ({ repo, issue, reason }) => apm.closeWork(repo, issue, reason));
  handle(workHandbackCheck, ({ repo, number }) => apm.handbackCheck(repo, number));
  handle(workHandback, ({ repo, number, agent, anyway }) => apm.handback(repo, number, { agent, anyway }));
  handle(supervisorStart, ({ repo }) => apm.startSupervisor(repo));
  handle(supervisorBindClaim, ({ repo }) => apm.bindSupervisorClaim(repo));
  handle(supervisorMode,({ repo, mode }) => apm.setSupervisorMode(repo, mode));
  handle(nonBlockingSet, ({ repo, enabled, wait }) => apm.setNonBlocking(repo, { enabled, wait }));
  handle(runtimeRelease, ({ repo, id }) => apm.release(repo, id));
  handle(runtimeExtend, ({ repo, id, for: f }) => apm.extend(repo, id, f));
  handle(profileUse, ({ repo, name, drain }) => apm.use(repo, name, drain));
  handle(profileNew, ({ repo, name, from }) => apm.newProfile(repo, name, from));
  handle(profileSave, ({ repo, name, changes }) => apm.save(repo, name, changes));
  handle(settingsSave, ({ repo, changes, settingsRepo }) => apm.saveSettings(repo, changes, settingsRepo));
  handle(overrideAdd, ({ repo, key, value, for: f, reason }) => apm.override(repo, key, value, f, reason));
  handle(grantRevoke, ({ repo, id }) => apm.revoke(repo, id));
  handle(permissionEntryAdd, ({ repo, entry }) => apm.permissionAdd(repo, entry));
  handle(permissionEntryEdit, ({ repo, id, changes }) => apm.permissionEdit(repo, id, changes));
  handle(permissionEntryRemove, ({ repo, id }) => apm.permissionRemove(repo, id));
  handle(permissionReplay, ({ repo, entry }) => apm.permissionReplay(repo, entry));
  // Hook events are hints only (spike S1): an APM run's turn, close or permission request ticks its repository's engine
  // early (without forcing a GitHub snapshot refresh when live webhooks are active). A supervisor's turn or close also
  // pushes fresh panel state immediately and nudges the engine (with a signal-rate-limited GitHub refresh on turn).
  const stopHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    await hooks.onTurnAfter(payload.agent);
    await intake.onTurn(paseo, payload);
  });
  const stopClose = server.addHook("agent.close.after", async ({ agent }) => {
    await hooks.onCloseAfter(agent);
  });
  // A permission request is answered by the fast-path broker (local state only, ~50 ms), not by the next tick.
  const stopPermission = server.addHook("agent.permission.before", async ({ agent }) => {
    await hooks.onPermissionBefore(agent);
  });
  handle(submitRequest, ({ repo, cwd, text, requestId, images, provider }, { paseo }) => intake.submit(paseo, { repo, cwd, text, requestId, images, provider }));
  handle(confirmRequest, ({ requestId }, { paseo }) => intake.confirm(paseo, requestId));
  handle(reviseRequest, async ({ requestId, feedback }, { paseo }) => {
    await intake.revise(paseo, requestId, feedback);
    return { ok: true as const };
  });
  handle(discardRequest, async ({ requestId }, { paseo }) => {
    await intake.discard(paseo, requestId);
    return { ok: true as const };
  });
  handle(retryRequest, async ({ requestId }, { paseo }) => {
    await intake.retry(paseo, requestId);
    return { ok: true as const };
  });
  handle(clearRequest, async ({ requestId }, { paseo }) => {
    await intake.clear(paseo, requestId);
    return { ok: true as const };
  });
  handle(undoRequest, ({ requestId }, { paseo }) => intake.undo(paseo, requestId));
  handle(reopenRequest, ({ requestId }, { paseo }) => intake.reopen(paseo, requestId));
  handle(setRequestType, ({ requestId }, { paseo }) => intake.setType(paseo, requestId));
  handle(requestProviders, ({ provider }, { paseo }) => intake.providers(paseo, provider));
  handle(repoFormats, async ({ fresh }) => {
    const { repos } = await readSettings();
    if (fresh) clearFormatCache();
    const results = await Promise.allSettled(repos.map(formatsOf));
    return {
      formats: results.map((r, i) => (r.status === "fulfilled"
        ? { repo: repos[i], source: r.value.source, names: r.value.formats.map((f) => f.name), error: r.value.error }
        : { repo: repos[i], source: "kit" as const, names: [], error: `Could not read the issue forms: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}` })),
    };
  });
  const feedTimers = { setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimer: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  handle(requestsFeed, requestsFeedHandler(intake.subscribe, feedTimers));
  handle(boardChanges, boardChangesHandler(watchers, () => ({ version, live: webhook.status().listening, repo: null, events: [] }), feedTimers));
  handle(webhookStatus, () => webhook.status());
  handle(webhookNewSecret, () => ({ secret: newWebhookSecret() }));
  handle(preferencesGet, () => {
    const { language, needsMigration } = readPreferences(process.env);
    return { language, needsMigration, ...readTimeZone(process.env) };
  });
  handle(preferencesSet, ({ language, timeZone }) => {
    writePreferences(process.env, { language, timeZone });
    return { ok: true as const };
  });
  handle(refreshRequests, async (_input, { paseo }) => {
    await intake.refresh(paseo);
    return { ok: true as const };
  });
  handle(whoami, async () => {
    try {
      return { user: await cachedLogin(), error: null };
    } catch (e) {
      // user null with no error means "gh is not signed in"; any other failure is reported as the error.
      const message = (e as Error).message;
      return { user: null, error: message === GH_SIGNED_OUT ? null : message };
    }
  });
  // Read-only list of the signed-in gh accounts (login and active only); `ghPath` tests a path before it is saved.
  handle(ghAccounts, async ({ ghPath }) => {
    const path = ghPath ?? (await readSettings()).ghPath;
    return listAccounts(path, async () => (await gh(["api", "user", "--jq", ".login"], undefined, { ghUser: "", ghPath: path })).trim() || null);
  });
  // Every repository must exist and be readable with this gh login before the settings are saved.
  handle(checkRepos, async ({ repos, ghUser, ghPath }) => {
    const failed = await Promise.all(repos.map((repo) =>
      gh(["repo", "view", repo, "--json", "name"], undefined, { ghUser, ghPath }).then(() => null, (e: Error) => {
        if (e.message === GH_SIGNED_OUT) throw e;
        return repo;
      })));
    return { missing: failed.filter((r): r is string => !!r) };
  });
  handle(legacyConfig, () => readLegacy());
  // The configs come from the one-minute cache; fresh (a Refresh) reads every file from GitHub again.
  handle(repoWorkflows, async ({ fresh }) => {
    const { repos } = await readSettings();
    return { workflows: await withEffectiveLanguages(await readWorkflows(repos, fresh), effectiveLanguage) };
  });
  // Read-only: the effective settings with their sources, and the redacted diagnostics text (server/about.ts).
  handle(aboutView, ({ fresh }, { paseo }) => buildAbout({
    settings: readSettings,
    login: cachedLogin,
    webhook: () => webhook.status(),
    web: () => webBoard.status(),
    checkouts: async () => (await stats.checkouts(paseo)).checkouts,
    workflows: async (repos) => withEffectiveLanguages(await readWorkflows(repos, fresh), effectiveLanguage),
    version: () => pluginVersion,
  }));
  handle(listRepos, async () =>({ repos: await board.listRepos() }));
  handle(boardIssues, async ({ repo, fresh }) => {
    const { items, errors, states, repoStates, blocked, blockedLabels, supervisors, repos } = await board.listIssues(repo, fresh);
    return { issues: items, repos, errors, states, repoStates, blocked, blockedLabels, supervisors };
  });
  handle(boardIssuePreview, ({ repo }) => board.issuePreview(repo));
  handle(moveIssue, ({ repo, number, to, reason, needed }) => board.moveIssue(repo, number, to, { reason, needed }));
  handle(commentIssue, async ({ repo, number, body, unblock }) => ({
    movedTo: await board.replyBlocked(repo, number, body, !!unblock),
  }));
  handle(toggleManual, async ({ repo, kind, number, manual }) => {
    const res = await board.setManual(repo, kind, number, manual);
    engines.nudge(repo, { refreshGithub: true });
    return res;
  });
  handle(boardPrs, async ({ fresh, repo }) => {
    const { items, errors, supervisors, repos } = await board.listPrs(fresh, repo);
    return { prs: items, repos, errors, supervisors };
  });
  handle(boardPrPreview, ({ repo }) => board.prPreview(repo));
  // A PR act moves the PR in the For you model: its PR list is read again at once, not after PR_LIST_MS.
  const prAct = async (repo: string, act: Promise<void>) => {
    await act;
    apm.prsChanged(repo);
    return { ok: true as const };
  };
  handle(approvePr, ({ repo, number, headSha }) => prAct(repo, board.approvePr(repo, number, headSha)));
  handle(requestChangesPr, ({ repo, number, headSha, body }) => prAct(repo, board.requestChangesPr(repo, number, headSha, body)));
  handle(selfApprovePr, ({ repo, number, headSha }) => prAct(repo, board.selfApprovePr(repo, number, headSha)));
  handle(acceptDesign, ({ repo, number, headSha }) => prAct(repo, board.acceptDesign(repo, number, headSha)));
  handle(prSummary, ({ repo, number }) => board.summarize(repo, number));
  handle(prImage, ({ repo, number, index }) => board.prImage(repo, number, index));
  handle(agentStats, (input, { paseo }) => stats.agentStats(paseo, input));
  handle(agentEva, (input, { paseo }) => stats.eva(paseo, input));
  handle(supervisorSummary, (input, { paseo }) => stats.supervisorSummary(paseo, input));
  // The Docs view: the tracked Markdown files of a configured repository's checkout on this host.
  const docs = createDocs({
    tracked: async (cwd) => (await run("git", ["-C", cwd, "ls-files", "-z", "--", "*.md"], { maxBuffer: 64 * 1024 * 1024, encoding: "buffer" })).stdout,
    realpath,
    // O_NONBLOCK: opening a FIFO that replaced a file does not wait for a writer.
    open: async (p) => {
      const h = await open(p, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        // bigint: an inode above 2^53 must not collide with another when the two ids are compared.
        const s = await h.stat({ bigint: true });
        return {
          isFile: s.isFile(), id: `${s.dev}:${s.ino}`, close: () => h.close(),
          // The byte limit holds while reading, so a file that grows after it was opened still stops at the limit.
          read: async (max) => { const buf = Buffer.alloc(max); let n = 0; for (;;) { const { bytesRead } = await h.read(buf, n, max - n, null); if (!bytesRead) break; n += bytesRead; if (n >= max) break; } return buf.subarray(0, n); },
        };
      } catch (e) { await h.close().catch((closeErr) => ignore("closing after a failed start; the start error is the one thrown", closeErr)); throw e; }
    },
    idOf: async (p) => { const s = await stat(p, { bigint: true }); return `${s.dev}:${s.ino}`; },
    toplevel: async (cwd) => (await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"])).stdout.trim() || null,
    remote: remoteOf,
    join,
  });
  // The checkout of a configured repository, or null when there is none (docs.checkout: a deleted, reused or partial path is none).
  const docsCheckout = async (repo: string) => {
    if (!(await readSettings()).repos.includes(repo)) throw new Error(`${repo} is not one of the configured repositories.`);
    return docs.checkout(await stats.checkout(await paseoApi(), repo), repo);
  };
  handle(docsList, async ({ repo }) => {
    const checkout = await docsCheckout(repo);
    return checkout ? { status: "ok" as const, files: await docs.list(checkout) } : { status: "no-checkout" as const };
  });
  handle(docsRead, async ({ repo, path }) => {
    const checkout = await docsCheckout(repo);
    if (!checkout) throw new Error(`No checkout of ${repo} on this host.`);
    return docs.read(checkout, path);
  });
  handle(statsCheckouts, (_input, { paseo }) => stats.checkouts(paseo));
  handle(checkCheckouts, ({ checkouts }) => stats.check(checkouts));
  return () => {
    stopHook();
    stopClose();
    stopPermission();
    void stopWarm();
    void stopForget();
    worker.stop();
    watchers.clear();
    notices.clear();
    // Waits for a running tick (a hot update's quiesce has kept a new one from starting), then closes the connection.
    const ended = engines.stop();
    void stopSettings();
    void webhook.stop();
    void stopWebSettings();
    void webBoard.stop();
    return ended.then(() => connection?.then((c) => c.close(), () => {}));
  };
}
