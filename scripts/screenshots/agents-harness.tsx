/// <reference lib="dom" />
// The Agents tab page (docs/design.md section 10): the real AgentsTab on a fake RPC and subscription that answer from
// agents-fixtures.ts, outside ApmScreen. A separate entry from harness.tsx, so `--ref` (Before images of a commit without
// the line) still builds. ?state=live|engine|warnings|backoff|crowded|many|empty|loading|error|stale|replay|replay-log|busy &compact=1 &motion=reduce.
// `replay`: run.mjs presses the tick of the failed verdict; the fake `apm.line.at` answers for the time asked (lineAtTime).
// `busy`: 1,700 events, so the track merges its ticks.
// `stale`: the first read works, the engine then pushes twice and the reads after it fail (the line stays under the banner).
// One theme: the line draws its own (FACTORY), whatever the host's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { AgentsTab } from "../../client/AgentsTab.tsx";
import { FACTORY } from "../../client/AgentsLine.tsx";
import { UiContext, type Ui } from "../../client/kit.tsx";
import { keptWrite } from "../../client/kept.ts";
import { AGENT_STATES, agentsFixture, BUSY_EVENTS, engineFeeds, EVENTS, lineAtTime, NOW, type AgentsState } from "./agents-fixtures.ts";

const q = new URLSearchParams(location.search);
const compact = q.get("compact") === "1";
const asked = (AGENT_STATES as readonly string[]).includes(q.get("state") ?? "") ? (q.get("state") as AgentsState) : "live";
// `lite`: the Lite mode of the tab (the Runs panel alone) on the live data. A kept mode is what the switch writes.
const lite = asked === "lite";
const state: AgentsState = lite ? "live" : asked;
if (lite) keptWrite("agents.mode", "full", "lite");

// light, as the stand-in Sheet is: the task brief the line opens is drawn in the host's tokens, outside the factory theme.
const host = { surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#e4e4e7", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a", accent: "#2563eb", accentForeground: "#ffffff", statusSuccess: "#059669", statusWarning: "#d97706", statusDanger: "#dc2626" };
document.body.style.background = lite ? host.surface0 : FACTORY.floor; // Lite draws in the host's tokens, as the board does
document.body.style.margin = "0";
const ui: Ui = { c: host as Ui["c"], base: host as Ui["c"], compact, touch: compact, reduceMotion: q.get("motion") === "reduce" || window.matchMedia("(prefers-reduced-motion: reduce)").matches, multi: false };

const fixture = agentsFixture(state);
const iso = (ms: number) => new Date(ms).toISOString();
const range = { from: "2026-12-01", to: "2026-12-11" };
const lineEvents = (state === "busy" ? BUSY_EVENTS : EVENTS).map((e) => ({ at: iso(e.at), kind: "event", issue: null, pr: null, role: null, station: null, run: null, outcome: null, provider: null, text: e.what }));
let reads = 0;
const atTime = (at: string) => (state === "replay" || state === "busy" || state === "brief-replay" || state === "replay-log" ? lineAtTime(fixture.data!, Date.parse(at)) : fixture.data!);
// The task brief of issue 219 (planner, then the implementer now running): the item's timeline the sheet draws.
const briefRun = (run: string, role: string, at: number, over: object) => ({
  kind: "run", at: iso(at), sinceMs: null, round: 1, issue: 219, run, role, station: null, provider: "codex", model: "gpt-5", attempt: 1, pr: null,
  queued: iso(at), started: iso(at), ended: null, reported: null, status: null, findings: null, head: null, note: null, quotaWaits: [], permissionWaits: [], ...over,
});
const brief = {
  issue: 219, truncated: false, range, durations: { rounds: [], maintainerWait: { totalMs: 0, spans: [] } },
  entries: [briefRun("run-p219", "planner", NOW - 90 * 60_000, { provider: "claude", model: "opus", status: "planned", ended: iso(NOW - 80 * 60_000) }),
    briefRun("run-i219", "implementer", NOW - 60 * 60_000, { sinceMs: 30 * 60_000, pr: 241 }),
    // The plan for PR 241 names no reviewer: the Review station is skipped, with the plan's reason.
    { kind: "review.skip", at: iso(NOW - 13 * 60_000), sinceMs: 47 * 60_000, round: 1, issue: 219, pr: 241, text: "Review skipped: implementer self-review is enough" }],
};
const invoke = async (method: string, input: { at: string }) => {
  if (method === "apm.line.brief") return brief;
  if (method === "apm.line.events") return { events: lineEvents, range, truncated: false };
  if (method === "apm.webhook.status") return { listening: state !== "engine", address: null, error: null, lastDelivery: null, lastRejected: null, repos: [{ repo: "acme/widgets", lastDelivery: null, lastEvent: null }], recent: [] };
  if (method !== "apm.line.at") throw new Error(`no fixture for ${method}`);
  reads++;
  if (state === "loading") return await new Promise(() => {});
  if (state === "error" || (state === "stale" && reads > 1)) throw new Error("engine panel exited 1");
  return { ...atTime(input.at), at: input.at, range, truncated: false };
};
const feeds = engineFeeds(state);
const subscribe = ((name: string, _input: unknown, h: { event(e: unknown): void }) => {
  let live = true;
  // The status feed pushes twice (the second push reads the line again); the inbox, runs and runtime feeds push once.
  const timers = name in feeds ? (name === "apm.engine.status" ? [150, 400] : [100]).map((ms) => setTimeout(() => live && h.event(feeds[name]), ms)) : [];
  return Object.assign(() => { live = false; timers.forEach(clearTimeout); }, { ready: Promise.resolve() });
}) as never;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

// The Board screen owns the full screen flag (it hides its toolbar); this page has no toolbar, so the flag only moves the control.
function Page() {
  const [full, setFull] = useState(false);
  return <AgentsTab repo="acme/widgets" full={full} onFull={setFull} />;
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
      <UiContext.Provider value={ui}>
        <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}><Page /></div>
      </UiContext.Provider>
    </PluginRpcProvider>
  </QueryClientProvider>,
);
