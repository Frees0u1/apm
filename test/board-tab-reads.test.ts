// Which tab starts which engine read (docs/board.md "Reads by tab"). `npm test` has no DOM, so the board is not mounted:
// these checks read the client source and the read list of scripts/bench-tabs/reads.mjs, and fail when a tab starts a
// read the list does not give it, or when a read is started for a repository that is not selected.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SHELL, TABS } from "../scripts/bench-tabs/reads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const clientFiles = fs.readdirSync(path.join(root, "client")).filter((f) => /\.tsx?$/.test(f)).map((f) => `client/${f}`);
const names = (reads: { name: string }[]) => reads.map((r) => r.name).sort();
const tab = (t: string) => names(TABS.find((x) => x.tab === t)!.reads);

test("the shell keeps the status, the inbox and the For you model, and no runs or runtime feed", () => {
  assert.deepEqual(names(SHELL).filter((n) => /Feed$|^engineStatus$|^inbox$/.test(n)), ["engineStatus", "forYouFeed", "inbox"]);
});

test("the For you model is one shell subscription, for the selected repository, and the badge and Needs you read it", () => {
  const engines = src("client/RepoEngines.tsx");
  assert.equal(engines.match(/useForYouFeed\(/g)?.length, 1);
  assert.match(engines, /useForYouFeed\(repo(, FOR_YOU_VIEW)?\)/);
  const users = clientFiles.filter((f) => /\buseForYouFeed\(/.test(src(f)) && f !== "client/Apm.tsx");
  assert.deepEqual(users, ["client/RepoEngines.tsx"]);
  assert.match(src("client/Screen.tsx"), /useContext\(ForYouContext\)/);
  assert.match(src("client/ReviewBoard.tsx"), /useContext\(ForYouContext\)/);
  // Needs you and the badge build no list of their own from the inbox.
  for (const f of ["client/NeedsYou.tsx", "client/ReviewBoard.tsx", "client/Screen.tsx"]) assert.doesNotMatch(src(f), /\binboxItems\b|forYouClear|reviewBadge/, f);
});

test("each PR act reads the For you PR list again at once, and the shown model leaves out a PR with a live act", () => {
  const server = src("index.server.ts");
  assert.match(server, /const prAct = async[^]*?apm\.prsChanged\(repo\)/);
  for (const rpc of ["approvePr", "requestChangesPr", "selfApprovePr", "acceptDesign"]) {
    assert.match(server, new RegExp(`\\bhandle\\(${rpc},[^\\n]*prAct\\(repo, board\\.${rpc}\\(`), rpc);
  }
  assert.match(src("client/RepoEngines.tsx"), /applied\.actedPrs\(k\)/);
});

test("For you, Tasks, Agents and APM open the runs and runtime feeds; Stats, Docs and the settings pages list none", () => {
  for (const t of ["For you", "Tasks", "Agents", "APM"]) assert.ok(tab(t).includes("runsFeed") && tab(t).includes("runtimeFeed"), t);
  for (const t of ["Stats", "Docs", "APM config", "APM permissions", "About"]) {
    assert.ok(!tab(t).includes("runsFeed") && !tab(t).includes("runtimeFeed"), t);
  }
  // Status and inbox belong to the shell only, never to a tab.
  for (const t of TABS) {
    const r = names(t.reads);
    assert.ok(!r.includes("engineStatus") && !r.includes("inbox"), `${t.tab} lists shell feeds`);
  }
});

test("the engine feeds are subscribed in client/Apm.tsx (and the APM view's own two) and nowhere else", () => {
  for (const f of clientFiles) {
    const subscribes = /\b(engineStatus|inbox|runsFeed|runtimeFeed|forYouFeed)\b\s+as never|use(?:Board)?Subscription\(\s*(engineStatus|inbox|runsFeed|runtimeFeed|forYouFeed)\b/.test(src(f));
    assert.equal(subscribes, f === "client/Apm.tsx", `${f} subscribes to an engine feed`);
  }
});

test("the shell part reads one repository; the tab part mounts only around For you and Tasks", () => {
  const screen = src("client/Screen.tsx");
  assert.match(screen, /<RepoEnginesProvider repo=\{repo\}>/);
  assert.doesNotMatch(screen, /<RepoEnginesProvider repos=/);
  const tabMounts = screen.match(/<TabEnginesProvider repo=\{repo\}><(\w+)/g)?.map((m) => m.replace(/.*></, "")) ?? [];
  assert.deepEqual(tabMounts.sort(), ["ReviewBoard", "TaskBoard"]);
  const engines = src("client/RepoEngines.tsx");
  assert.equal(engines.match(/useShellEngine\(/g)?.length, 1);
  assert.equal(engines.match(/useTabEngine\(/g)?.length, 1);
  // The only user of the full snapshot is Agents Full flow, which reads status and inbox from RepoEnginesContext.
  const users = clientFiles.filter((f) => /\buseRepoEngineSnapshot\(/.test(src(f)) && f !== "client/Apm.tsx");
  assert.deepEqual(users, ["client/AgentsTab.tsx"]);
});

test("only the shell opens engineStatus and inbox; outbox, APM, Agents Full and Agents Lite read RepoEnginesContext", () => {
  // No client file outside client/RepoEngines.tsx and the definitions in client/Apm.tsx calls useEngineStatus, useShellEngine or useFeed<Inbox>.
  for (const f of clientFiles) {
    const s = src(f);
    if (f !== "client/Apm.tsx") {
      assert.doesNotMatch(s, /\buseEngineStatus\(/, `${f} opens its own engineStatus subscription`);
      assert.doesNotMatch(s, /useFeed<Inbox>\(/, `${f} opens its own inbox subscription`);
    }
    if (f !== "client/Apm.tsx" && f !== "client/RepoEngines.tsx") {
      assert.doesNotMatch(s, /\buseShellEngine\(/, `${f} opens its own shell engine subscriptions`);
    }
  }
  // Inside client/Apm.tsx, useEngineStatus and useFeed<Inbox> are called only in useShellEngine, and useShellEngine is never called.
  const apm = src("client/Apm.tsx");
  assert.equal(apm.match(/\buseEngineStatus\(/g)?.length, 1);
  assert.equal(apm.match(/useFeed<Inbox>\(/g)?.length, 1);
  assert.equal(apm.match(/\buseShellEngine\(/g)?.length, 1); // definition only
  // The four views read the shell feeds through useShellFeeds (from RepoEnginesContext, lowercase key).
  const engines = src("client/RepoEngines.tsx");
  assert.match(engines, /export function useShellFeeds\(repo: string\)[^}]*useContext\(RepoEnginesContext\)\.get\(repo\.toLowerCase\(\)\)/);
  assert.match(src("client/SupervisorOutbox.tsx"), /\buseShellFeeds\(/);
  assert.match(src("client/AgentsLite.tsx"), /\buseShellFeeds\(/);
  assert.match(apm, /function useRepoEngineSnapshot\(repo: string\): RepoEngineSnapshot \{[^;]*useShellFeeds\(repo\)/);
  assert.match(apm, /function StatusTab\([^)]*\)[^]*?useShellFeeds\(p\.repo\)/);
  assert.match(src("client/AgentsTab.tsx"), /\buseRepoEngineSnapshot\(repo\)/);
  // Agents Full surfaces a failed shell inbox with Retry wired to the shell subscription's retry.
  assert.match(src("client/AgentsTab.tsx"), /inboxGate\?\.state === "failed"[^;]*retry: inboxGate\.retry/);
  assert.match(src("client/AgentsLine.tsx"), /inboxError \?[^]*?FeedRetry[^]*?onRetry=\{inboxError\.retry\}/);
});

test("the repository title reads no repository's inbox", () => {
  const title = src("client/RepoTitle.tsx");
  assert.doesNotMatch(title, /RepoEnginesContext|reviewBadge|inbox/);
});

test("one webhook status query: one hook, one key, one interval", () => {
  for (const f of clientFiles) {
    const s = src(f);
    if (f !== "client/useWebhookStatus.ts") assert.doesNotMatch(s, /\bwebhookStatus\b/, `${f} reads webhookStatus itself`);
    if (f !== "client/useWebhookStatus.ts" && f !== "client/refresh.ts") assert.doesNotMatch(s, /["']webhook-status["']/, `${f} names the query key`);
  }
  assert.equal(src("client/useWebhookStatus.ts").match(/refetchInterval/g)?.length, 1);
});

test("the permission lists load only when the panel opens, and every write reads page and lists again (AC-6)", () => {
  const s = src("client/ApmSettings.tsx");
  // The page read carries no lists. The group's own query runs only once the Permissions section mounts, and Settings
  // mounts a section only after it was shown (client/SettingsView.tsx, `mounted`).
  assert.match(s, /queryKey: PERMISSIONS_KEY\(repo\), queryFn: \(\) => get\(\{ repo \}\) \}\)/);
  const view = src("client/SettingsView.tsx");
  assert.match(view, /const mounted = \(id: string\) => id === "board" \|\| seen\.includes\(id\)/);
  assert.match(view, /pane\("permissions", <PermissionsPage key=\{repo\} repo=\{repo\} \/>\)/);
  assert.match(s, /writeRefreshKeys\(repo\)\.map\(\(queryKey\) => qc\.invalidateQueries\(\{ queryKey \}\)\)/);
  assert.match(src("client/settings-layout.ts"), /writeRefreshKeys = \(repo: string\) => \[configViewKey\(repo\), permissionsKey\(repo\), configKeysKey\(repo\)\]/);
  assert.equal(s.match(/\buseRpc\(permissionsGet\)/g)?.length, 1);
  for (const f of clientFiles) if (f !== "client/ApmSettings.tsx") assert.doesNotMatch(src(f), /\bpermissionsGet\b/, f);
});
