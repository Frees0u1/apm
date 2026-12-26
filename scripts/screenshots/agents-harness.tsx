/// <reference lib="dom" />
// The Agents tab page (docs/design.md section 10): the real AgentsTab on a fake RPC and subscription that answer from
// agents-fixtures.ts, outside ApmScreen. A separate entry from harness.tsx, so `--ref` (Before images of a commit without
// the line) still builds. ?state=live|engine|warnings|backoff|crowded|many|empty|loading|error|stale|history|history-invalid &compact=1 &motion=reduce &lang=<tag>.
// `history`: run.mjs types 219 in the footer's Issue history and opens it, so the picture shows the task brief of issue 219.
// `history-invalid`: run.mjs types 0 and presses Open, so the picture shows the footer's error.
// `stale`: the first read works, the engine then pushes twice and the reads after it fail (the line stays under the banner).
// The line draws its own theme (FACTORY), whatever the host's; ?theme=light|dark only sets the host tokens of the task brief sheet.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { AgentsTab } from "../../client/AgentsTab.tsx";
import { FACTORY } from "../../client/AgentsLine.tsx";
import { RepoEnginesProvider } from "../../client/RepoEngines.tsx";
import { setLanguage, t } from "../../client/i18n/index.ts";
import { UiContext, type Ui } from "../../client/kit.tsx";
import { keptWrite } from "../../client/kept.ts";
import { AGENT_STATES, agentsFixture, dispatchIssues, engineFeeds, NOW, type AgentsState } from "./agents-fixtures.ts";
import type { LineData } from "../../client/agents-line.ts";

const q = new URLSearchParams(location.search);
const lang = q.get("lang");
if (lang) setLanguage(lang);
(window as unknown as { __t?: typeof t }).__t = t;
const compact = q.get("compact") === "1";
const asked = (AGENT_STATES as readonly string[]).includes(q.get("state") ?? "") ? (q.get("state") as AgentsState) : "live";
// `lite`: the Lite mode of the tab (the Runs panel alone) on the live data. A kept mode is what the switch writes.
const lite = asked === "lite";
// `planned`, `planned-shut`: the live feeds with the planned area open or collapsed (the line has crates of its own, agentsFixture).
const planned = asked === "planned";
const state: AgentsState = lite || asked === "planned" || asked === "planned-shut" ? "live" : asked;
if (lite) keptWrite("agents.mode", "full", "lite");
if (planned) keptWrite("agents.planned", false, true);

// The task brief the line opens is drawn in the host's tokens, outside the factory theme: ?theme=light (the default) or dark.
const dark = q.get("theme") === "dark";
const hostLight = { surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#e4e4e7", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a", accent: "#2563eb", accentForeground: "#ffffff", statusSuccess: "#059669", statusWarning: "#d97706", statusDanger: "#dc2626" };
const hostDark = { surface0: "#181b1a", surface1: "#1e2120", surface2: "#2a2e2d", border: "#3a3f3e", foreground: "#e8eae9", foregroundMuted: "#9aa19f", accent: "#4d8dff", accentForeground: "#ffffff", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171" };
const host = dark ? hostDark : hostLight;
(window as unknown as { __shotColors: typeof host }).__shotColors = host; // the stand-in Sheet draws on the host tokens
document.body.style.background = lite ? host.surface0 : FACTORY.floor; // Lite draws in the host's tokens, as the board does
document.body.style.margin = "0";
const ui: Ui = { c: host as Ui["c"], base: host as Ui["c"], compact, touch: compact, reduceMotion: q.get("motion") === "reduce" || window.matchMedia("(prefers-reduced-motion: reduce)").matches, multi: false };

const fixture = agentsFixture(asked === "planned" || asked === "planned-shut" ? asked : state);
const iso = (ms: number) => new Date(ms).toISOString();
const range = { from: "2026-12-01", to: "2026-12-11" };
let reads = 0;
// The task brief of issue 219 (planner, then the implementer now running): the item's timeline the sheet draws.
const briefRun = (run: string, role: string, at: number, over: object) => ({
  kind: "run", at: iso(at), sinceMs: null, round: 1, issue: 219, run, role, station: null, provider: "codex", model: "gpt-5", attempt: 1, pr: null,
  queued: iso(at), started: iso(at), ended: null, reported: null, status: null, findings: null, head: null, note: null, quotaWaits: [], permissionWaits: [], ...over,
});
// Shaped like a real item: a planner, a slot wait with six busy items, the implementer opening PR 241, one engine rework entry
// (conflict, twice) and the fix run, a permission wait the maintainer allowed once, then a reviewer that read an older head.
const m = (min: number) => NOW - (200 - min) * 60_000;
const brief = {
  issue: 219, truncated: false, range, durations: { rounds: [], maintainerWait: { totalMs: 0, spans: [] } },
  entries: [
    briefRun("run-p219", "planner", m(0), { provider: "claude", model: "opus", status: "planned", ended: iso(m(8)), reported: iso(m(8)) }),
    briefRun("run-i219", "implementer", m(50), {
      sinceMs: 50 * 60_000, status: "awaiting-approval", pr: 241, head: "9f3c2a1b7d", ended: iso(m(75)), reported: iso(m(75)),
      slotWait: { ms: 31 * 60_000, busy: [1678, 1697, 1730, 1731, 1732, 1733] },
    }),
    { kind: "rework", at: iso(m(80)), sinceMs: 5 * 60_000, round: 2, issue: 219, pr: 241, head: "9f3c2a1b7d", actor: "engine", reason: "conflict", count: 2, text: "PR 241 conflicts with the default branch: sent back ×2" },
    briefRun("run-f219", "implementer", m(82), {
      sinceMs: 2 * 60_000, round: 2, cause: "rework", pr: 241, status: "awaiting-approval", head: "c41d8e0a55", ended: iso(m(120)), reported: iso(m(120)),
      permissionWaits: [{ from: iso(m(90)), to: iso(m(112)), request: "q1", subject: "git push origin agent/issue-219", decision: "allow", answer: "once", by: "maintainer", waitMs: 22 * 60_000 }],
    }),
    briefRun("run-r219", "reviewer", m(122), { sinceMs: 40 * 60_000, round: 2, status: "reviewed", findings: 1, pr: 241, head: "9f3c2a1b7d", stale: true, ended: iso(m(140)), reported: iso(m(140)) }),
    // The plan for PR 241 names no reviewer for the next head: the Review station is skipped, with the plan's reason.
    { kind: "review.skip", at: iso(m(187)), sinceMs: 47 * 60_000, round: 2, issue: 219, pr: 241, text: "Review skipped: implementer self-review is enough" },
    // Two decisions on PR 241: one by another login, one by the supervisor.
    { kind: "approval", at: iso(m(192)), sinceMs: 5 * 60_000, round: 2, issue: 219, pr: 241, by: "octocat", role: "human", outcome: "approved", text: "human approved PR 241" },
    { kind: "approval", at: iso(m(196)), sinceMs: 4 * 60_000, round: 2, issue: 219, pr: 241, by: "acme-maintainer", role: "supervisor", outcome: "approved", text: "supervisor approved PR 241" },
  ],
};
// ?then=ship|plan: `window.__next()` (run.mjs --frames exit-ship, exit-plan) moves the line one step and reads it again: crate 223
// ships (its lane leaves and the belt takes a crate), or crate 214 finishes Plan (it joins the planned group).
let moved = false;
const after = (data: LineData): LineData => q.get("then") === "ship"
  ? { ...data, shipped: data.shipped + 1, shipItems: [{ pr: 244, issue: 223, title: "Agents: merge progress", at: iso(NOW) }, ...(data.shipItems ?? [])],
      crates: data.crates.map((c) => (c.issue === 223 ? { ...c, station: "shipped" as const, trail: [...c.trail, { station: "merge" as const, outcome: "done" as const, at: NOW, pr: 244 }] } : c)) }
  : { ...data, crates: data.crates.map((c) => (c.issue === 214 ? { ...c, station: "implement" as const, agents: [], trail: [{ station: "plan" as const, outcome: "done" as const, at: NOW, pr: null }] } : c)) };
const invoke = async (method: string) => {
  if (method === "apm.line.brief") return brief;
  if (method === "apm.issues") return { issues: dispatchIssues };
  if (method === "apm.webhook.status") return { listening: state !== "engine", address: null, error: null, lastDelivery: null, lastRejected: null, repos: [{ repo: "acme/widgets", lastDelivery: null, lastEvent: null }], recent: [] };
  if (method !== "apm.line.at") throw new Error(`no fixture for ${method}`);
  reads++;
  if (state === "loading") return await new Promise(() => {});
  if (state === "error" || (state === "stale" && reads > 1)) throw new Error("engine panel exited 1");
  return { ...(moved ? after(fixture.data!) : fixture.data!), at: iso(Date.now()), range, truncated: false };
};
const feeds = engineFeeds(state);
const subscribe = ((name: string, _input: unknown, h: { event(e: unknown): void }) => {
  let live = true;
  // The status feed pushes twice (the second push reads the line again); the inbox, runs and runtime feeds push once.
  const timers = name in feeds ? (name === "apm.engine.status" ? [150, 400] : [100]).map((ms) => setTimeout(() => live && h.event(feeds[name]), ms)) : [];
  return Object.assign(() => { live = false; timers.forEach(clearTimeout); }, { ready: Promise.resolve() });
}) as never;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
(window as unknown as { __next(): void }).__next = () => { moved = true; void client.refetchQueries(); };

// The Board screen owns the full screen flag (it hides its toolbar); this page has no toolbar, so the flag only moves the control.
function Page() {
  const [full, setFull] = useState(false);
  return (
    <RepoEnginesProvider repo="acme/widgets">
      <AgentsTab repo="acme/widgets" full={full} onFull={setFull} />
    </RepoEnginesProvider>
  );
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
