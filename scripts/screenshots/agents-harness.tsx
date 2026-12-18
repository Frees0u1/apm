/// <reference lib="dom" />
// The Agents tab page (docs/design.md section 10): the real AgentsTab on a fake RPC and subscription that answer from
// agents-fixtures.ts, outside ApmScreen. A separate entry from harness.tsx, so `--ref` (Before images of a commit without
// the line) still builds. ?state=live|engine|warnings|backoff|crowded|many|empty|loading|error|stale|replay|busy &compact=1 &motion=reduce.
// `replay`: run.mjs presses the tick of the failed verdict; the fake `apm.line.at` answers for the time asked (lineAtTime).
// `busy`: 1,700 events, so the track merges its ticks.
// `stale`: the first read works, the engine then pushes twice and the reads after it fail (the line stays under the banner).
// One theme: the line draws its own (FACTORY), whatever the host's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { AgentsTab } from "../../client/AgentsTab.tsx";
import { FACTORY } from "../../client/AgentsLine.tsx";
import { UiContext, type Ui } from "../../client/kit.tsx";
import { AGENT_STATES, agentsFixture, BUSY_EVENTS, engineFeeds, EVENTS, lineAtTime, type AgentsState } from "./agents-fixtures.ts";

const q = new URLSearchParams(location.search);
const compact = q.get("compact") === "1";
const state = (AGENT_STATES as readonly string[]).includes(q.get("state") ?? "") ? (q.get("state") as AgentsState) : "live";
// The host's dark tokens: the line replaces them with its own, so they only show if something escapes the theme.
const host = { surface0: "#18181b", surface1: "#1f1f23", surface2: "#27272a", border: "#3f3f46", foreground: "#fafafa", foregroundMuted: "#a1a1aa", accent: "#6d9bff", accentForeground: "#0b0b0d", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171" };
document.body.style.background = FACTORY.floor;
document.body.style.margin = "0";
const ui: Ui = { c: host as Ui["c"], base: host as Ui["c"], compact, touch: compact, reduceMotion: q.get("motion") === "reduce", multi: false };

const fixture = agentsFixture(state);
const iso = (ms: number) => new Date(ms).toISOString();
const range = { from: "2026-12-01", to: "2026-12-11" };
const lineEvents = (state === "busy" ? BUSY_EVENTS : EVENTS).map((e) => ({ at: iso(e.at), kind: "event", issue: null, pr: null, role: null, station: null, run: null, outcome: null, provider: null, text: e.what }));
let reads = 0;
const atTime = (at: string) => (state === "replay" || state === "busy" ? lineAtTime(fixture.data!, Date.parse(at)) : fixture.data!);
const invoke = async (method: string, input: { at: string }) => {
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

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
      <UiContext.Provider value={ui}>
        <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}><AgentsTab repo="acme/widgets" /></div>
      </UiContext.Provider>
    </PluginRpcProvider>
  </QueryClientProvider>,
);
