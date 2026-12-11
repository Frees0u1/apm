// The Agents tab prototype's data (docs/design.md section 10): one matrix per state the design shows, typed by the
// client's own matrix types and the card avatar's CardAgent, so the fixtures cannot drift from what the view draws.
import { agentName, type AgentProvider, type AgentRole, type AgentStatus, type CardAgent } from "../../shared/agents.ts";
import type { EngineRow, MatrixCell, MatrixData, MatrixGroup, ReplayEvent } from "../../client/agents-matrix.ts";

export const AGENT_STATES = ["live", "engine", "replay", "crowded", "many", "empty", "loading", "error"] as const;
export type AgentsState = (typeof AGENT_STATES)[number];

// A fixed day, so every screenshot reads the same times.
const day = Date.UTC(2026, 11, 11);
const t = (h: number, m: number) => day + (h * 60 + m) * 60_000;
export const NOW = t(14, 5);
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const agent = (id: string, role: AgentRole, provider: AgentProvider, status: AgentStatus, model: string | null = null): CardAgent =>
  ({ id, name: agentName(id), role, provider, model, status, since: new Date(NOW - 6 * 60_000).toISOString(), open: "self" });
const group = (issue: number, title: string, prs: number[], activity: number, over: Partial<MatrixGroup> = {}): MatrixGroup => ({
  issue, title, parent: null, activity, attention: false,
  columns: [{ key: `i${issue}`, kind: "issue", number: issue }, ...prs.map((n) => ({ key: `p${n}`, kind: "pr" as const, number: n }))],
  ...over,
});
const cell = (role: AgentRole, column: string, agents: CardAgent[], paused = false): MatrixCell => ({ role, column, agents, paused });

const split = { number: 217, title: "Agents tab" };
const groups: MatrixGroup[] = [
  group(212, "Webhook retries back off", [230, 236], t(14, 2), { attention: true }),
  group(214, "Board: drag between lanes", [], t(13, 58)),
  group(215, "Stats: cost per model", [238], t(13, 40)),
  group(216, "Settings: profile diff", [], t(13, 56)),
  group(218, "Agents: history read model", [], t(13, 12), { parent: split }),
  group(219, "Agents: live matrix", [241], t(13, 50), { parent: split }),
  group(220, "Docs: setup guide", [240], t(12, 20)),
];
const cells: MatrixCell[] = [
  cell("verifier", "p230", [agent("run-v230", "verifier", "claude", "idle", "sonnet")]),
  cell("implementer", "p236", [agent("run-i236", "implementer", "claude", "running", "opus")]),
  cell("reviewer", "p236", [agent("run-r236", "reviewer", "codex", "attention", "gpt-5")]),
  cell("planner", "i214", [agent("run-p214", "planner", "claude", "running", "opus")]),
  cell("implementer", "p238", [agent("run-i238", "implementer", "codex", "running", "gpt-5")]),
  cell("verifier", "p238", [agent("run-v238", "verifier", "claude", "running", "sonnet")]),
  cell("implementer", "i216", [agent("run-i216", "implementer", "agy", "idle")], true),
  cell("planner", "i218", [agent("run-p218", "planner", "gemini", "idle")]),
  cell("implementer", "p241", [agent("run-i241", "implementer", "gemini", "running")]),
  cell("verifier", "p240", [agent("run-v240", "verifier", "claude", "idle", "sonnet")]),
];
const engineRows: EngineRow[] = [
  { role: "planner", word: "Admitted", slots: "1 of 2", tone: "ok" },
  { role: "implementer", word: "Quota wait", slots: "3 of 3", tone: "warn" },
  { role: "reviewer", word: "Permission ask", slots: "1 of 1", tone: "warn" },
  { role: "verifier", word: "Next: PR 240", slots: "1 of 2", tone: "ok" },
];
const engine = { head: { word: "Running", tone: "ok" as const, facts: ["tick 12 s", "1 hold", "Live updates on", "merge: PR 240 next"] }, rows: engineRows };
const live: MatrixData = { groups, cells, engine };

// The same morning as events: the matrix at each one is rebuilt from the run records (here, by hand).
export const EVENTS: ReplayEvent[] = [
  [t(8, 10), "planner started on #212"], [t(8, 31), "planner done on #212"], [t(8, 33), "implementer started on #212"],
  [t(9, 12), "PR 230 opened"], [t(9, 42), "verifier failed PR 230"], [t(10, 5), "PR 236 opened"],
  [t(11, 50), "planner started on #214"], [t(13, 31), "implementer paused for quota"], [t(13, 50), "PR 241 opened"], [t(14, 2), "reviewer asks a permission"],
].map(([at, what]) => ({ at: at as number, clock: clock(at as number), what: what as string }));

// The matrix after event `i`: the early part of the day is spelled out, later events show the live matrix.
export function frameAt(i: number): MatrixData {
  if (i < 0) return { groups: [], cells: [], engine };
  if (i >= 6) return live;
  const g212 = group(212, "Webhook retries back off", i >= 5 ? [230, 236] : i >= 3 ? [230] : [], EVENTS[i].at);
  const replayCells: MatrixCell[] = [
    cell("planner", "i212", [agent("run-p212", "planner", "claude", i === 0 ? "running" : "idle", "opus")]),
    ...(i >= 2 && i < 3 ? [cell("implementer", "i212", [agent("run-i212", "implementer", "claude", "running", "opus")])] : []),
    ...(i >= 3 ? [cell("implementer", "p230", [agent("run-i212", "implementer", "claude", i === 3 ? "running" : "idle", "opus")])] : []),
    ...(i >= 3 ? [cell("verifier", "p230", [agent("run-v230", "verifier", "claude", i === 3 ? "running" : "idle", "sonnet")])] : []),
    ...(i >= 5 ? [cell("implementer", "p236", [agent("run-i236", "implementer", "claude", "running", "opus")])] : []),
  ];
  const rows: EngineRow[] = [
    { role: "planner", word: i === 0 ? "Admitted" : "Idle", slots: i === 0 ? "1 of 2" : "0 of 2", tone: i === 0 ? "ok" : "muted" },
    { role: "implementer", word: i >= 2 ? "Admitted" : "Idle", slots: i >= 2 ? "1 of 3" : "0 of 3", tone: i >= 2 ? "ok" : "muted" },
    { role: "reviewer", word: "Idle", slots: "0 of 1", tone: "muted" },
    { role: "verifier", word: i === 4 ? "Verdict: fail" : i === 3 ? "Admitted" : "Idle", slots: i === 3 ? "1 of 2" : "0 of 2", tone: i === 4 ? "danger" : i === 3 ? "ok" : "muted" },
  ];
  return { groups: [g212, group(220, "Docs: setup guide", [240], t(7, 55))], cells: [...replayCells, cell("verifier", "p240", [agent("run-v240", "verifier", "claude", "idle", "sonnet")])], engine: { head: { ...engine.head, facts: ["tick 12 s", "no holds", "Live updates on"] }, rows } };
}

// The data each state shows; the replay state opens at 09:42 (the verifier failed PR 230).
export function agentsFixture(state: AgentsState): { data: MatrixData | null; loading: boolean; error: string | null; at: number } {
  switch (state) {
    case "replay": return { data: null, loading: false, error: null, at: EVENTS[4].at };
    case "crowded": return {
      data: { ...live, cells: [...live.cells.filter((x) => !(x.role === "implementer" && x.column === "p236")),
        cell("implementer", "p236", [agent("run-i236", "implementer", "claude", "running", "opus"), agent("run-i236b", "implementer", "codex", "attention"), agent("run-i236c", "implementer", "agy", "idle"), agent("run-i236d", "implementer", "muse", "idle")])],
      engine: { ...engine, rows: [...engineRows, { role: "setup", word: "Running", slots: null, tone: "ok", agents: [agent("run-s1", "setup", "claude", "running")] }] } },
      loading: false, error: null, at: NOW,
    };
    case "many": {
      const extra = Array.from({ length: 26 }, (_, n) => group(300 + n, `Backlog item ${n + 1}`, n % 3 ? [] : [400 + n], t(11, 59 - n)));
      // Six of the 26 backlog items have an agent; the other 20 fold into the trailing column.
      const extraCells = extra.flatMap((g, n) => (n % 5 ? [] : [cell(n % 4 ? "implementer" : "planner", g.columns[g.columns.length - 1].key, [agent(`run-m${n}`, n % 4 ? "implementer" : "planner", (["claude", "codex", "agy"] as const)[n % 3], n % 6 ? "idle" : "running")])]));
      return { data: { ...live, groups: [...groups, ...extra], cells: [...cells, ...extraCells] }, loading: false, error: null, at: NOW };
    }
    case "engine": return {
      data: { ...live, engine: {
        head: { word: "Paused · quota", tone: "warn", facts: ["claude 5h 92%", "resumes 17:20", "2 holds", "Live updates off"] },
        rows: [
          { role: "planner", word: "Paused", slots: "0 of 2", tone: "warn" },
          { role: "implementer", word: "Quota wait", slots: "2 of 3", tone: "warn" },
          { role: "reviewer", word: "Backing off 3m", slots: "1 of 1", tone: "warn" },
          { role: "verifier", word: "Next: PR 240", slots: "1 of 2", tone: "ok" },
        ],
      } },
      loading: false, error: null, at: NOW,
    };
    case "empty": return { data: { groups: [], cells: [], engine: { head: { word: "Running", tone: "ok", facts: ["tick 8 s", "no holds", "Live updates on"] }, rows: engineRows.map((r) => ({ ...r, word: "Idle", slots: r.slots?.replace(/^\d+/, "0") ?? null, tone: "muted" as const })) } }, loading: false, error: null, at: NOW };
    case "loading": return { data: null, loading: true, error: null, at: NOW };
    case "error": return { data: null, loading: false, error: "engine panel exited 1", at: NOW };
    default: return { data: live, loading: false, error: null, at: NOW };
  }
}
