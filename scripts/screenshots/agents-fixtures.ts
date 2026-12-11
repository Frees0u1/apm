// The Agents tab prototype's data (docs/design.md section 10): the line in each state the design shows, typed by the
// client's own line types and the card avatar's CardAgent, so the fixtures cannot drift from what the view draws.
import { agentName, type AgentProvider, type AgentRole, type AgentStatus, type CardAgent } from "../../shared/agents.ts";
import { STATIONS, type Crate, type EngineHead, type LineData, type ReplayEvent, type Stamp, type Station, type StationState, type Tone } from "../../client/agents-line.ts";

export const AGENT_STATES = ["live", "engine", "replay", "crowded", "many", "empty", "loading", "error"] as const;
export type AgentsState = (typeof AGENT_STATES)[number];

// A fixed day, so every screenshot reads the same times.
const day = Date.UTC(2026, 11, 11);
const t = (h: number, m: number) => day + (h * 60 + m) * 60_000;
export const NOW = t(14, 5);
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const agent = (id: string, role: AgentRole, provider: AgentProvider, status: AgentStatus, model: string | null = null): CardAgent =>
  ({ id, name: agentName(id), role, provider, model, status, since: new Date(NOW - 6 * 60_000).toISOString(), open: "self" });
const crate = (issue: number, title: string, station: Crate["station"], since: number, agents: CardAgent[] = [], prs: number[] = [], trail: Stamp[] = [], over: Partial<Crate> = {}): Crate =>
  ({ issue, title, prs, station, agents, since, trail, ...over });
const ok = (station: Station, at: number, pr: number | null = null): Stamp => ({ station, outcome: "done", at, pr });
const fail = (station: Station, at: number, pr: number | null = null): Stamp => ({ station, outcome: "fail", at, pr });
const st = (station: Station, word: string, tone: Tone, slots: string | null = null): StationState => ({ station, word, tone, slots });
const running: EngineHead = { word: "Running", tone: "ok", facts: ["tick 12 s", "1 hold", "live updates on"], running: true };

// The replayed item's day, stamp by stamp: planned, PR 230 built, failed at verify and sent back, PR 236 built, verified.
const trail212 = [ok("plan", t(8, 31)), ok("implement", t(9, 12), 230), fail("verify", t(9, 42), 230), ok("implement", t(10, 5), 236), ok("verify", t(11, 40), 236)];
const c220 = crate(220, "Docs: setup guide", "merge", t(7, 55), [], [240], [ok("plan", t(6, 10)), ok("implement", t(6, 50), 240), ok("verify", t(7, 20), 240), ok("review", t(7, 55), 240)], { waitsOnYou: true });
const trail209 = [ok("plan", t(5, 0)), ok("implement", t(5, 40), 233), ok("verify", t(6, 20), 233), ok("review", t(7, 10), 233)];

const liveCrates: Crate[] = [
  crate(214, "Board: drag between lanes", "plan", t(13, 58), [agent("run-p214", "planner", "claude", "running", "opus")]),
  crate(218, "Agents: history read model", "plan", t(13, 12)),
  crate(216, "Settings: profile diff", "implement", t(13, 31), [agent("run-i216", "implementer", "agy", "idle")], [], [ok("plan", t(12, 50))], { paused: true }),
  crate(219, "Agents: live line", "implement", t(13, 50), [agent("run-i219", "implementer", "codex", "running", "gpt-5")], [241], [ok("plan", t(13, 20))]),
  crate(215, "Stats: cost per model", "verify", t(13, 40), [agent("run-v215", "verifier", "claude", "running", "sonnet")], [238], [ok("plan", t(11, 5)), ok("implement", t(13, 30), 238)]),
  crate(212, "Webhook retries back off", "review", t(14, 2), [agent("run-r212", "reviewer", "codex", "attention", "gpt-5")], [230, 236], trail212),
  crate(221, "CLI: doctor hints", "review", t(13, 20), [agent("run-r221", "reviewer", "claude", "running", "opus")], [242], [ok("plan", t(10, 10)), ok("implement", t(12, 30), 242), ok("verify", t(13, 20), 242)]),
  c220,
  crate(209, "Logs: rotate files", "shipped", t(10, 5), [], [233], [...trail209, ok("merge", t(10, 5), 233)]),
];
const liveStations: StationState[] = [
  st("plan", "Admitted", "ok", "1 of 2"),
  st("implement", "Quota wait", "warn", "2 of 3"),
  st("verify", "Running", "ok", "1 of 2"),
  st("review", "Permission ask", "warn", "2 of 2"),
  st("merge", "Needs approval", "warn"),
];
const live: LineData = { crates: liveCrates, stations: liveStations, engine: running, shipped: 14, repo: [] };

// The same day as events: the line at each one is rebuilt from the run records (here, by hand).
export const EVENTS: ReplayEvent[] = [
  [t(8, 10), "planner started on #212"], [t(8, 31), "planner handed #212 to implement"], [t(8, 33), "implementer started on #212"],
  [t(9, 12), "PR 230 opened, to verify"], [t(9, 42), "verifier failed PR 230, back to implement"], [t(10, 5), "PR 236 opened, to verify; PR 233 merged"],
  [t(11, 50), "#212 to review; planner started on #214"], [t(13, 31), "implementer paused for quota"], [t(13, 50), "PR 241 opened"], [t(14, 2), "reviewer asks a permission"],
].map(([at, what]) => ({ at: at as number, clock: clock(at as number), what: what as string }));

// The engine's word per station in a replayed frame: running when a robot there runs, else waiting or idle.
function stationsOf(crates: Crate[]): StationState[] {
  return STATIONS.map((s) => {
    const here = crates.filter((c) => c.station === s);
    if (here.some((c) => c.agents.some((a) => a.status === "running"))) return st(s, "Running", "ok");
    if (here.some((c) => c.paused)) return st(s, "Quota wait", "warn");
    if (here.some((c) => c.waitsOnYou)) return st(s, "Needs approval", "warn");
    return here.length ? st(s, "Queued", "muted") : st(s, "Idle", "muted");
  });
}

// The line after event `i`.
export function frameAt(i: number): LineData {
  if (i >= 9) return live;
  const r = (role: AgentRole) => [agent(`run-${role[0]}212`, role, "claude", "running", role === "verifier" ? "sonnet" : "opus")];
  const c212 = [
    crate(212, "Webhook retries back off", "plan", EVENTS[0].at, r("planner")),
    crate(212, "Webhook retries back off", "implement", EVENTS[1].at, [], [], trail212.slice(0, 1)),
    crate(212, "Webhook retries back off", "implement", EVENTS[2].at, r("implementer"), [], trail212.slice(0, 1)),
    crate(212, "Webhook retries back off", "verify", EVENTS[3].at, r("verifier"), [230], trail212.slice(0, 2)),
    crate(212, "Webhook retries back off", "implement", EVENTS[4].at, r("implementer"), [230], trail212.slice(0, 3)),
    crate(212, "Webhook retries back off", "verify", EVENTS[5].at, r("verifier"), [230, 236], trail212.slice(0, 4)),
    crate(212, "Webhook retries back off", "review", EVENTS[6].at, r("reviewer"), [230, 236], trail212),
  ][Math.min(Math.max(i, 0), 6)];
  const crates: Crate[] = [
    ...(i >= 0 ? [c212] : []),
    ...(i >= 6 ? [crate(214, "Board: drag between lanes", "plan", EVENTS[6].at, [agent("run-p214", "planner", "claude", "running", "opus")])] : []),
    ...(i >= 7 ? [crate(216, "Settings: profile diff", "implement", EVENTS[7].at, [agent("run-i216", "implementer", "agy", "idle")], [], [ok("plan", t(12, 50))], { paused: true })] : []),
    ...(i >= 8 ? [crate(219, "Agents: live line", "implement", EVENTS[8].at, [agent("run-i219", "implementer", "codex", "running", "gpt-5")], [241], [ok("plan", t(13, 20))])] : []),
    i >= 7 ? crate(215, "Stats: cost per model", "verify", EVENTS[7].at, [agent("run-v215", "verifier", "claude", "running", "sonnet")], [238], [ok("plan", t(7, 40)), ok("implement", t(13, 30), 238)])
      : crate(215, "Stats: cost per model", "implement", t(7, 40), [agent("run-i215", "implementer", "codex", "running", "gpt-5")], [], [ok("plan", t(7, 40))]),
    c220,
    i >= 5 ? crate(209, "Logs: rotate files", "shipped", EVENTS[5].at, [], [233], [...trail209, ok("merge", t(10, 5), 233)])
      : crate(209, "Logs: rotate files", "merge", t(7, 10), [], [233], trail209),
  ];
  return { crates, stations: stationsOf(crates), engine: { ...running, facts: ["tick 12 s", "no holds", "live updates on"] }, shipped: i >= 5 ? 13 : 12, repo: [] };
}

// The data each state shows; the replay state opens at 09:42 (the verifier failed PR 230 and its item went back).
export function agentsFixture(state: AgentsState): { data: LineData | null; loading: boolean; error: string | null; at: number } {
  switch (state) {
    case "replay": return { data: live, loading: false, error: null, at: EVENTS[4].at };
    case "crowded": return {
      data: { ...live, crates: live.crates.map((c) => c.issue !== 212 ? c : { ...c, agents: [
        agent("run-r212", "reviewer", "codex", "attention", "gpt-5"), agent("run-r212b", "reviewer", "claude", "running", "opus"),
        agent("run-r212c", "reviewer", "muse", "idle"), agent("run-r212d", "reviewer", "agy", "idle")] }),
      repo: [agent("run-s1", "setup", "claude", "running", "opus")] },
      loading: false, error: null, at: NOW,
    };
    case "many": {
      // 26 backlog items nobody works on yet: they fold into the queue lane.
      const extra = Array.from({ length: 26 }, (_, n) => {
        const station: Station = n < 12 ? "plan" : n < 22 ? "implement" : "verify";
        const trail = station === "plan" ? [] : station === "implement" ? [ok("plan", t(9, n))] : [ok("plan", t(9, n)), ok("implement", t(11, n), 400 + n)];
        return crate(300 + n, `Backlog item ${n + 1}`, station, t(11, 59 - n), [], station === "verify" ? [400 + n] : [], trail);
      });
      return { data: { ...live, crates: [...live.crates, ...extra] }, loading: false, error: null, at: NOW };
    }
    case "engine": return {
      data: { ...live,
        crates: live.crates.map((c) => (c.agents.some((a) => a.provider === "claude") ? { ...c, paused: true, agents: c.agents.map((a) => ({ ...a, status: a.status === "attention" ? a.status : "idle" as const })) } : c)),
        engine: { word: "Paused · quota", tone: "warn", facts: ["claude 5h 92%", "resumes 17:20", "2 holds", "live updates off"], running: false },
        stations: [st("plan", "Paused", "warn", "0 of 2"), st("implement", "Quota wait", "warn", "2 of 3"), st("verify", "Quota wait", "warn", "0 of 2"), st("review", "Backing off 3m", "warn", "1 of 2"), st("merge", "Needs approval", "warn")] },
      loading: false, error: null, at: NOW,
    };
    case "empty": return { data: { crates: [], stations: STATIONS.map((s) => st(s, "Idle", "muted")), engine: { ...running, facts: ["tick 8 s", "no holds", "live updates on"] }, shipped: 14, repo: [] }, loading: false, error: null, at: NOW };
    case "loading": return { data: null, loading: true, error: null, at: NOW };
    case "error": return { data: null, loading: false, error: "engine panel exited 1", at: NOW };
    default: return { data: live, loading: false, error: null, at: NOW };
  }
}
