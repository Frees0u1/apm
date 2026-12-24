// The Agents tab prototype's data (docs/design.md section 10): the line in each state the design shows, typed by the
// client's own line types and the card avatar's CardAgent, so the fixtures cannot drift from what the view draws.
import { agentName, type AgentProvider, type AgentRole, type AgentStatus, type CardAgent } from "../../shared/agents.ts";
import { STATIONS, type Crate, type EngineHead, type LineData, type ReplayEvent, type Stamp, type Station, type StationState, type Tone } from "../../client/agents-line.ts";

export const AGENT_STATES = ["live", "engine", "warnings", "backoff", "crowded", "many", "empty", "loading", "error", "stopped", "stale", "replay", "busy", "brief-crate", "brief-robot", "brief-replay", "replay-log", "lite"] as const;
export type AgentsState = (typeof AGENT_STATES)[number];

// A fixed day, so every screenshot reads the same times.
const day = Date.UTC(2026, 11, 11);
const t = (h: number, m: number) => day + (h * 60 + m) * 60_000;
export const NOW = t(14, 5);
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const agent = (id: string, role: AgentRole, provider: AgentProvider, status: AgentStatus, model: string | null = null): CardAgent =>
  ({ id, run: id, name: agentName(id), role, provider, model, status, since: new Date(NOW - 6 * 60_000).toISOString(), open: "self" });
const crate = (issue: number, title: string, station: Crate["station"], since: number, agents: CardAgent[] = [], prs: number[] = [], trail: Stamp[] = [], over: Partial<Crate> = {}): Crate =>
  ({ issue, title, prs, station, agents, since, trail, ...over });
const ok = (station: Station, at: number, pr: number | null = null): Stamp => ({ station, outcome: "done", at, pr });
const fail = (station: Station, at: number, pr: number | null = null): Stamp => ({ station, outcome: "fail", at, pr });
const st = (station: Station, word: string, tone: Tone, slots: string | null = null): StationState => ({ station, word, tone, slots });
const running: EngineHead = { word: "Running", tone: "ok", facts: ["tick 12 s", "1 hold", "live updates on"], running: true };

// The replayed item's day, stamp by stamp: planned, PR 230 built and reviewed, failed at verify and sent back, PR 236
// built and still in review (its reviewer asks a permission).
const trail212 = [ok("plan", t(8, 31)), ok("implement", t(9, 12), 230), ok("review", t(9, 20), 230), fail("verify", t(9, 42), 230), ok("implement", t(10, 5), 236)];
const c220 = crate(220, "Docs: setup guide", "approval", t(7, 55), [], [240], [ok("plan", t(6, 10)), ok("implement", t(6, 50), 240), ok("review", t(7, 20), 240), ok("verify", t(7, 40), 240)], { waitsOnYou: true, approval: { state: "Awaiting approval", by: null, actor: null, pr: 240, head: "a", at: new Date(t(7, 40)).toISOString() } });
const c222 = crate(222, "Agents: approval states", "merge", t(7, 58), [], [243], [ok("plan", t(6, 12)), ok("implement", t(6, 52), 243), ok("review", t(7, 22), 243), ok("verify", t(7, 42), 243)], { waitsOnYou: true, approval: { state: "Human approved", by: "octocat", actor: "human", pr: 243, head: "b", at: new Date(t(7, 50)).toISOString() } });
const c223 = crate(223, "Agents: merge progress", "merge", t(8, 5), [], [244], [ok("plan", t(6, 15)), ok("implement", t(6, 55), 244), ok("review", t(7, 25), 244), ok("verify", t(7, 45), 244)], { approval: { state: "Supervisor approved", by: "bot", actor: "supervisor", pr: 244, head: "c", at: new Date(t(7, 55)).toISOString() }, merge: { pr: 244, head: "c", since: t(8, 5) } });
const c224 = crate(224, "Agents: rework loop", "approval", t(8, 10), [], [245], [ok("plan", t(6, 18)), ok("implement", t(6, 58), 245), ok("review", t(7, 28), 245), ok("verify", t(7, 48), 245)], { waitsOnYou: true, approval: { state: "Human rejected", by: "octocat", actor: "human", pr: 245, head: "d", at: new Date(t(7, 58)).toISOString() }, rework: { pr: 245, at: t(8, 8) } });
const trail209 = [ok("plan", t(5, 0)), ok("implement", t(5, 40), 233), ok("review", t(6, 20), 233), ok("verify", t(7, 10), 233)];

const liveCrates: Crate[] = [
  crate(214, "Board: drag between lanes", "plan", t(13, 58), [agent("run-p214", "planner", "claude", "running", "opus")]),
  crate(218, "Agents: history read model", "plan", t(13, 12)),
  crate(216, "Settings: profile diff", "implement", t(13, 31), [agent("run-i216", "implementer", "agy", "idle")], [], [ok("plan", t(12, 50))], { paused: true }),
  crate(219, "Agents: live line", "implement", t(13, 50), [agent("run-i219", "implementer", "codex", "running", "gpt-5")], [241], [ok("plan", t(13, 20))],
    { reviewSkip: { pr: 241, at: t(13, 52), reason: "implementer self-review is enough" } }),
  crate(215, "Stats: cost per model", "verify", t(13, 40), [agent("run-v215", "verifier", "claude", "running", "sonnet")], [238], [ok("plan", t(11, 5)), ok("implement", t(13, 30), 238), ok("review", t(13, 35), 238)]),
  crate(212, "Webhook retries back off", "review", t(14, 2), [agent("run-r212", "reviewer", "codex", "attention", "gpt-5")], [230, 236], trail212),
  crate(221, "CLI: doctor hints", "review", t(13, 20), [agent("run-r221", "reviewer", "claude", "running", "opus")], [242], [ok("plan", t(10, 10)), ok("implement", t(12, 30), 242)]),
  crate(225, "Agents: review findings", "implement", t(13, 45), [agent("run-i225", "implementer", "claude", "running", "opus")], [246], [ok("plan", t(12, 0)), ok("implement", t(12, 40), 246), fail("review", t(13, 10), 246)]),
  c220,
  c222,
  c223,
  c224,
  crate(209, "Logs: rotate files", "shipped", t(10, 5), [], [233], [...trail209, ok("merge", t(10, 5), 233)]),
];
const liveStations: StationState[] = [
  st("plan", "Admitted", "ok", "1 of 2"),
  st("implement", "Quota wait", "warn", "2 of 3"),
  st("review", "Permission ask", "warn", "2 of 2"),
  st("verify", "Running", "ok", "1 of 2"),
  st("approval", "Awaiting approval", "warn"),
  st("merge", "Running", "ok"),
];
const live: LineData = {
  crates: liveCrates, stations: liveStations, engine: running, shipped: 14,
  shipItems: [
    { pr: 233, issue: 209, title: "Logs: rotate files", at: new Date(t(10, 5)).toISOString() },
    { pr: 229, issue: 207, title: "Board: compact header", at: new Date(t(9, 40)).toISOString() },
    { pr: 227, issue: 205, title: "Engine: merge queue", at: new Date(t(9, 15)).toISOString() },
    { pr: 225, issue: 203, title: "CLI: doctor checks", at: new Date(t(8, 50)).toISOString() },
    { pr: 224, issue: null, title: "Chore: update lockfile", at: new Date(t(8, 20)).toISOString() },
  ],
  repo: [],
  supervisor: { agentId: "agent-sup", provider: "claude", mode: "autopilot", since: null, status: "running" },
};

// The same day as events: the line at each one is rebuilt from the run records (here, by hand).
export const EVENTS: ReplayEvent[] = [
  [t(8, 10), "planner started on #212"], [t(8, 31), "planner handed #212 to implement"], [t(8, 33), "implementer started on #212"],
  [t(9, 12), "PR 230 opened, to review"], [t(9, 20), "reviewers approved PR 230"], [t(9, 42), "verifier failed PR 230, back to implement"],
  [t(10, 5), "PR 236 opened, to review; PR 233 merged"],
  [t(11, 50), "#212 still in review; planner started on #214"], [t(13, 31), "implementer paused for quota"], [t(13, 50), "PR 241 opened"],
  [t(13, 52), "Review skipped for PR 241: implementer self-review is enough"], [t(14, 2), "reviewer asks a permission"], [t(14, 8), "supervisor approved PR 236"],
].map(([at, what]) => ({ at: at as number, clock: clock(at as number), what: what as string }));

// A busy day: 1,700 events from 06:00 to 14:00 (every 17 s), so the track must merge its ticks (design 10.9).
export const BUSY_EVENTS: ReplayEvent[] = Array.from({ length: 1700 }, (_, n) => {
  const at = t(6, 0) + n * 17_000;
  return { at, clock: clock(at), what: n % 40 === 0 ? `PR ${200 + n / 40} opened, to verify` : `run ${n} progressed` };
});

// The line as it stood at `at`, cut from the live line: a crate shows once its first stamp or arrival is before `at`, with
// the stamps up to `at`, at the station after its last stamp, and nobody working on it.
export function lineAtTime(data: LineData, at: number): LineData {
  const crates = data.crates
    .filter((c) => Math.min(c.since, c.trail[0]?.at ?? c.since) <= at)
    .map((c) => {
      const trail = c.trail.filter((s) => s.at <= at);
      const last = trail[trail.length - 1];
      const next = last ? STATIONS[Math.min(STATIONS.indexOf(last.station) + (last.outcome === "fail" ? 0 : 1), STATIONS.length - 1)] : STATIONS[0];
      return { ...c, trail, station: trail.length === c.trail.length ? c.station : next, agents: trail.length === c.trail.length ? c.agents : [] };
    });
  return { ...data, crates };
}


// The engine feeds behind the plates and the booth (apm.engine.status, apm.inbox, apm.runs, apm.runtime), relative to the
// real clock because the tab reads it. `live`: Admitted, Quota wait, Running, Permission ask and Awaiting approval with the
// engine running; `warnings`: Paused, Quota wait, Running, Permission ask and Awaiting approval; `backoff`: Backing off
// on every plate (the GitHub rate limit); `engine`: the provider out for quota, Next: PR at merge.
const min = 60_000;
export function engineFeeds(state: AgentsState, now: number = Date.now()): Record<string, unknown> {
  const iso = (ms: number) => new Date(ms).toISOString();
  const quota = state === "engine";
  const resumes = new Date(now);
  resumes.setHours(17, 20, 0, 0);
  const claude = quota
    ? { name: "claude", allowed: true, running: [], pause: { id: "q1", kind: "pause", at: iso(now - 5 * min), by: "engine", reason: "quota: 5h 92%", provider: "claude", until: resumes.toISOString() },
        quota: { error: null, windows: [{ name: "5h", usedPercent: 92, resetsAt: resumes.toISOString() }] }, status: { available: false, kind: "threshold", detail: null, pausePercent: 90, resetsAt: resumes.toISOString() } }
    : { name: "claude", allowed: true, running: [], pause: null, quota: null, status: null };
  const status = {
    repo: "acme/widgets", at: iso(now), host: { checkout: "/repo", running: true, lastTick: now - 12_000, error: null }, error: null,
    panel: {
      health: { lastTick: iso(now - 12_000), error: null, ...(state === "backoff" ? { rateLimitBackoff: { attempts: 2, until: iso(now + 2.5 * min) } } : {}) }, stale: false, supervisorMode: state === "live" ? "autopilot" : "idle",
        supervisor: state === "live" ? { id: "s1", host: "mira", since: iso(now - 3600_000), seen: iso(now - 20_000), agentId: "agent-sup", online: true, provider: "claude" } : null, preflight: null, profile: { name: "default", overrides: 0 },
      providers: [claude], attention: 0, queue: 0,
      capacity: [{ role: "planner", active: 1, max: 2 }, { role: "implementer", active: 2, max: 3 }, { role: "verifier", active: 1, max: 2 }, { role: "reviewer", active: 2, max: 2 }],
    },
    pauses: state === "warnings" ? [{ id: "p1", kind: "pause", at: iso(now - 20 * min), by: "maintainer", role: "planner", until: iso(now + 40 * min), reason: "planner freeze" }] : [],
    overrides: [], openDecisions: 0, counts: { runs: state === "warnings" ? 0 : 4, waits: 1 },
  };
  const entry = (over: object) => ({ pr: 240, issue: 220, title: "Docs: setup guide", head: "a", approvedHead: null, stage: "waiting", why: "", needsYou: false, ...over });
  // The engine queues a PR it can merge and writes one that waits on the maintainer to `holds`.
  const mergeQueue = { snapshotAt: null, prs: quota ? [entry({ stage: "next", position: 1 })] : [], holds: quota ? [] : [entry({ needsYou: true, stage: "awaiting-approval" })], merged: [] };
  const permission = { run: "r-rev", request: "q1", role: "reviewer", provider: "claude", model: null, ref: { pr: 242 }, agentId: null, subject: "git fetch", rule: null, pattern: null, at: iso(now - 3 * min) };
  const run = (role: string, runState: string, over: object = {}) => ({ run: `r-${role}-${runState}`, role, state: runState, attempt: 1, ref: { issue: 219 }, provider: "claude", model: null, startedBy: null, times: {}, note: null, agentId: null, result: null, delivery: null, routed: null, ...over });
  const quotaReason = { substate: "queued: quota", kind: "quota", pool: "claude", provider: "claude", retryAt: iso(now + 10 * min) };
  const runs = state === "live" ? [run("implementer", "suspended", { queueReason: quotaReason }), run("verifier", "running")]
    : state.startsWith("brief") ? [run("implementer", "running", { run: "run-i219", agentId: "run-i219", provider: "codex", model: "gpt-5" })]
    : [run("implementer", "suspended", { queueReason: quotaReason }), run("verifier", "running"), run("planner", "running")];
  // An empty line: nothing runs, waits or queues.
  if (state === "empty") {
    return {
      "apm.engine.status": status,
      "apm.inbox": { repo: "acme/widgets", decisions: [], permissions: [], noVerdict: [], mergeQueue: null, error: null },
      "apm.runs": { repo: "acme/widgets", runs: [], runsTotal: 0, runsMore: 0, runsCursor: null, queued: [], error: null },
      "apm.runtime": { repo: "acme/widgets", entries: [], error: null },
    };
  }
  return {
    "apm.engine.status": status,
    "apm.inbox": { repo: "acme/widgets", decisions: [], permissions: [permission], noVerdict: [], mergeQueue, error: null },
    "apm.runs": { repo: "acme/widgets", runs, runsTotal: runs.length, runsMore: 0, runsCursor: null, queued: state === "live" ? [{ role: "planner", phase: null, issue: 214, pr: null, attempt: 1, at: null, reasons: [], selfClearing: false }] : [], error: null },
    "apm.runtime": { repo: "acme/widgets", entries: [{ id: "h1", kind: "hold", at: iso(now - 40 * min), by: "maintainer", reason: "release freeze", issue: 47 }, ...(quota ? [{ id: "h2", kind: "hold", at: iso(now - 30 * min), by: "supervisor", pr: 930 }] : [])], error: null },
  };
}

// The data each state shows. `stale` is the live line whose second read fails (the harness answers so): the line stays
// under the error banner.
export function agentsFixture(state: AgentsState): { data: LineData | null; loading: boolean; error: string | null } {
  switch (state) {
    case "crowded": return {
      data: { ...live, crates: live.crates.map((c) => c.issue !== 212 ? c : { ...c, agents: [
        agent("run-r212", "reviewer", "codex", "attention", "gpt-5"), agent("run-r212b", "reviewer", "claude", "running", "opus"),
        agent("run-r212c", "reviewer", "muse", "idle"), agent("run-r212d", "reviewer", "agy", "idle")] }),
      repo: [agent("run-s1", "setup", "claude", "running", "opus")] },
      loading: false, error: null,
    };
    // Crates stopped on stations with every mark at once (design 10.3): a crowded Implement crate (two robots and +N, a
    // second visit, paused), a held crate at Approval with a robot, a rejected approval with a robot, a skipped review with a
    // robot, a crate sent back for rework at Merge with a robot, a merging crate with a robot, and a lane with no agent. The
    // Merging card and the Rework mark never show together (a merge attempt clears the Rework mark).
    case "stopped": {
      const trail = (...s: Stamp[]) => [ok("plan", t(6, 10)), ...s];
      const crew = [agent("run-i300", "implementer", "claude", "running", "opus"), agent("run-i300b", "implementer", "codex", "attention", "gpt-5"), agent("run-i300c", "reviewer", "agy", "idle"), agent("run-i300d", "reviewer", "muse", "idle"), agent("run-i300e", "reviewer", "claude", "idle")];
      const stopped: Crate[] = [
        crate(300, "Crowded: two robots and more", "implement", t(13, 0), crew, [250, 251], trail(ok("implement", t(7, 0), 250), fail("review", t(7, 30), 250)), { paused: true }),
        crate(306, "Three robots, paused", "implement", t(13, 1), crew.slice(0, 3), [257], trail(ok("implement", t(7, 0), 257)), { paused: true }),
        crate(301, "Held for approval", "approval", t(13, 5), [agent("run-v301", "verifier", "claude", "running", "sonnet")], [252], trail(ok("implement", t(7, 0), 252), ok("review", t(7, 20), 252), ok("verify", t(7, 40), 252)), { waitsOnYou: true }),
        crate(302, "Rejected approval", "approval", t(13, 6), [agent("run-v302", "verifier", "agy", "running")], [253], trail(ok("implement", t(7, 0), 253), ok("review", t(7, 20), 253), ok("verify", t(7, 40), 253)), { waitsOnYou: true, approval: { state: "Human rejected", by: "octocat", actor: "human", pr: 253, head: "e", at: new Date(t(7, 58)).toISOString() } }),
        crate(303, "Review skipped", "review", t(13, 7), [agent("run-r303", "reviewer", "codex", "running", "gpt-5")], [254], trail(ok("implement", t(7, 0), 254)), { reviewSkip: { pr: 254, at: t(7, 5), reason: "implementer self-review is enough" } }),
        crate(304, "Rework at Merge", "merge", t(13, 8), [agent("run-m304", "implementer", "claude", "running", "opus")], [255], trail(ok("implement", t(7, 0), 255), ok("review", t(7, 20), 255), ok("verify", t(7, 40), 255)),
          { approval: { state: "Supervisor approved", by: "bot", actor: "supervisor", pr: 255, head: "f", at: new Date(t(7, 55)).toISOString() }, rework: { pr: 255, at: t(8, 8) } }),
        crate(307, "Merging with a robot", "merge", t(13, 10), [agent("run-m307", "implementer", "codex", "running", "gpt-5")], [258], trail(ok("implement", t(7, 0), 258), ok("review", t(7, 20), 258), ok("verify", t(7, 40), 258)),
          { approval: { state: "Human approved", by: "octocat", actor: "human", pr: 258, head: "g", at: new Date(t(7, 55)).toISOString() }, merge: { pr: 258, head: "g", since: t(8, 5) } }),
        crate(305, "No agent yet", "verify", t(13, 9), [], [256], trail(ok("implement", t(7, 0), 256)), { idle: { status: "Waiting for dispatch", reason: "Runtime hold: release freeze", tone: "warn" } }),
      ];
      return { data: { ...live, crates: stopped }, loading: false, error: null };
    }
    case "many": {
      // 26 backlog items nobody works on yet: they fold into the queue lane.
      const extra = Array.from({ length: 26 }, (_, n) => {
        const station: Station = n < 12 ? "plan" : n < 22 ? "implement" : "verify";
        const trail = station === "plan" ? [] : station === "implement" ? [ok("plan", t(9, n))] : [ok("plan", t(9, n)), ok("implement", t(11, n), 400 + n)];
        return crate(300 + n, `Backlog item ${n + 1}`, station, t(11, 59 - n), [], station === "verify" ? [400 + n] : [], trail);
      });
      return { data: { ...live, crates: [...live.crates, ...extra] }, loading: false, error: null };
    }
    case "engine": return {
      data: { ...live,
        crates: live.crates.map((c) => (c.agents.some((a) => a.provider === "claude") ? { ...c, paused: true, agents: c.agents.map((a) => ({ ...a, status: a.status === "attention" ? a.status : "idle" as const })) } : c)),
        engine: { word: "Paused · quota", tone: "warn", facts: ["claude 5h 92%", "resumes 17:20", "2 holds", "live updates off"], running: false },
        stations: [st("plan", "Paused", "warn", "0 of 2"), st("implement", "Quota wait", "warn", "2 of 3"), st("verify", "Quota wait", "warn", "0 of 2"), st("review", "Backing off 3m", "warn", "1 of 2"), st("merge", "Needs approval", "warn")] },
      loading: false, error: null,
    };
    case "empty": return { data: { crates: [], stations: STATIONS.map((s) => st(s, "Idle", "muted")), engine: { ...running, facts: ["tick 8 s", "no holds", "live updates on"] }, shipped: 14, shipItems: [], repo: [], supervisor: null }, loading: false, error: null };
    case "loading": return { data: null, loading: true, error: null };
    case "error": return { data: null, loading: false, error: "engine panel exited 1" };
    default: return { data: live, loading: false, error: null };
  }
}
