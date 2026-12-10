// Agent avatars on PR and issue cards (docs/design.md 2.6): who works or worked on a card, as the engine's run registry and Paseo see it.
// Pure, so the server (ledger), the client (Paseo snapshots) and the tests share one definition.

export const AGENT_ROLES = ["planner", "implementer", "reviewer", "verifier", "setup"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const isAgentRole = (s: string): s is AgentRole => (AGENT_ROLES as readonly string[]).includes(s);

export const AGENT_PROVIDERS = ["claude", "codex", "agy", "codebuddy", "opencode", "gemini", "muse"] as const;
export type AgentProvider = (typeof AGENT_PROVIDERS)[number] | "other";
// A pool name is cut at the colon (agy:gemini is agy); anything else is "other", which draws the neutral avatar.
export const providerOf = (p: string | null | undefined): AgentProvider => {
  const base = String(p ?? "").split(":")[0].trim().toLowerCase();
  return (AGENT_PROVIDERS as readonly string[]).includes(base) ? (base as AgentProvider) : "other";
};

// One family per provider (its hue), one shade per role. Every shade is >= 3.1:1 against surface1 in both bundled
// themes (#fafafa, #1E2120); white features on it are >= 3.5:1. Identity data like label colors: a deliberate
// exception to "never hardcode" (design 2.6.2), and never the only cue (shape and badge carry the same).
export const AGENT_COLORS: Record<AgentProvider, Record<AgentRole, string>> = {
  claude: { planner: "#C3412E", implementer: "#C0592D", verifier: "#BD6B2C", reviewer: "#B87B2B", setup: "#906856" },
  codex: { planner: "#167E4D", implementer: "#188766", verifier: "#19907C", reviewer: "#1B9793", setup: "#4A7B6C" },
  agy: { planner: "#2C6FBB", implementer: "#4A73D4", verifier: "#6578DB", reviewer: "#7B7EE0", setup: "#5E719C" },
  codebuddy: { planner: "#8A4DD0", implementer: "#9453CC", verifier: "#9E59C6", reviewer: "#A860C0", setup: "#8A6AA6" },
  opencode: { planner: "#C03F80", implementer: "#C4457F", verifier: "#C84B80", reviewer: "#CC5282", setup: "#94607C" },
  gemini: { planner: "#0F7A99", implementer: "#14829E", verifier: "#1A8AA2", reviewer: "#2292A5", setup: "#4B7F8E" },
  muse: { planner: "#9C7300", implementer: "#A86E00", verifier: "#B07600", reviewer: "#B57E00", setup: "#8A6D2B" },
  other: { planner: "#6E6E6E", implementer: "#777777", verifier: "#808080", reviewer: "#888888", setup: "#717171" },
};
export const ROLE_LABEL: Record<AgentRole, string> = { planner: "Planner", implementer: "Implementer", verifier: "Verifier", reviewer: "Reviewer", setup: "Setup" };
// Lucide names for the role badge.
export const ROLE_ICON: Record<AgentRole, string> = { planner: "ListTree", implementer: "Hammer", verifier: "ShieldCheck", reviewer: "ScanSearch", setup: "Wrench" };

/* ---------- Names, like Docker's: adjective_surname, computed from the agent id ---------- */

// Docker's adjectives without the negative ones.
export const ADJECTIVES = [
  "admiring", "adoring", "affectionate", "amazing", "awesome", "blissful", "bold", "brave",
  "charming", "clever", "compassionate", "competent", "confident", "cool", "dazzling", "determined",
  "eager", "ecstatic", "elastic", "elated", "elegant", "eloquent", "epic", "exciting",
  "fervent", "festive", "flamboyant", "focused", "friendly", "funny", "gallant", "gifted",
  "gracious", "happy", "hopeful", "inspiring", "jolly", "jovial", "keen", "kind",
  "laughing", "loving", "lucid", "magical", "modest", "musing", "nifty", "nostalgic",
  "optimistic", "peaceful", "practical", "quirky", "relaxed", "romantic", "serene", "sharp",
  "stoic", "sweet", "tender", "upbeat", "vibrant", "vigilant", "wonderful", "zealous",
] as const;
// Notable scientists and engineers, from Docker's list.
export const SURNAMES = [
  "babbage", "bardeen", "bell", "booth", "brahmagupta", "carson", "cerf", "chandrasekhar",
  "curie", "darwin", "dijkstra", "einstein", "elion", "euler", "faraday", "fermi",
  "feynman", "franklin", "galileo", "gauss", "goldberg", "goodall", "hamilton", "hawking",
  "heisenberg", "hodgkin", "hopper", "hypatia", "johnson", "kalam", "kepler", "knuth",
  "lamarr", "lamport", "leakey", "liskov", "lovelace", "maxwell", "mayer", "mccarthy",
  "meitner", "mendel", "mirzakhani", "morse", "newton", "noether", "pascal", "pasteur",
  "perlman", "raman", "ritchie", "sammet", "shannon", "snyder", "sutherland", "swanson",
  "tesla", "thompson", "torvalds", "turing", "wilson", "wozniak", "wright", "yalow",
] as const;

// 32-bit FNV-1a over UTF-16 code units: the same id hashes the same on every device.
export function fnv1a(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
export const agentName = (id: string) => {
  const h = fnv1a(id);
  return `${ADJECTIVES[h % ADJECTIVES.length]}_${SURNAMES[(h >>> 8) % SURNAMES.length]}`;
};
// Names for one card, in display order: a clash gets _2, _3, as Docker does.
export function namesFor(ids: string[]): string[] {
  const seen = new Map<string, number>();
  return ids.map((id) => {
    const base = agentName(id);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base}_${n}` : base;
  });
}

/* ---------- The engine's run registry (runs/<run>.json in the state directory) ---------- */

export type LedgerAgent = { issue: number; role: AgentRole; id: string | null; status: "running" | "idle"; since: string | null; provider: string | null };

const LIVE = ["queued", "starting", "running", "waiting"];

// One entry per run record (workflow/spec/engine.md "Run record"): its issue (or PR), role, the backend's agent id,
// running while the run is live, since it started, and the APM provider. Unreadable records and roles the board does
// not show are skipped.
export function runsLedger(runs: unknown[]): LedgerAgent[] {
  const out: LedgerAgent[] = [];
  for (const raw of runs) {
    const r = raw as { ref?: { issue?: unknown; pr?: unknown }; role?: unknown; state?: unknown; backend?: { agentId?: unknown } | null; provider?: unknown; times?: { started?: unknown; starting?: unknown; admitted?: unknown } } | null;
    const issue = Number(r?.ref?.issue ?? r?.ref?.pr);
    const role = String(r?.role ?? "").toLowerCase();
    if (!Number.isSafeInteger(issue) || issue <= 0 || !isAgentRole(role)) continue;
    const since = [r!.times?.started, r!.times?.starting, r!.times?.admitted].find((t): t is string => typeof t === "string") ?? null;
    out.push({
      issue, role, id: typeof r!.backend?.agentId === "string" ? r!.backend.agentId : null,
      status: LIVE.includes(String(r!.state)) ? "running" : "idle", since, provider: typeof r!.provider === "string" ? r!.provider : null,
    });
  }
  return out;
}

// By time, not by string: the two shapes write different precision (`…:05Z` vs `…:05.300Z`). Unknown is oldest;
// a tie goes to the later line.
export const time = (since: string | null) => { const t = since ? Date.parse(since) : NaN; return Number.isNaN(t) ? -Infinity : t; };
const newer = (a: { since: string | null }, b: { since: string | null }) => time(a.since) >= time(b.since);

// Agents for one item (a PR and its linked issues): dedupe by id (the newest line wins, and takes the provider of
// another line for the same id when it has none, in whichever order they come). Distinct ids of the same role are
// kept so past agents stay visible alongside current ones. Id-less lines are dropped: they cannot be named or opened.
export function itemAgents(ledger: LedgerAgent[], numbers: number[]): LedgerAgent[] {
  const want = new Set(numbers);
  const byId = new Map<string, LedgerAgent>();
  for (const a of ledger) {
    if (!want.has(a.issue) || !a.id) continue;
    const old = byId.get(a.id);
    const keep = !old || newer(a, old) ? a : old;
    byId.set(a.id, { ...keep, provider: keep.provider ?? (keep === a ? old?.provider : a.provider) ?? null });
  }
  return [...byId.values()].sort(
    (x, y) => AGENT_ROLES.indexOf(x.role) - AGENT_ROLES.indexOf(y.role) || time(y.since) - time(x.since) || x.id!.localeCompare(y.id!),
  );
}
export const issueAgents = (ledger: LedgerAgent[], issue: number): LedgerAgent[] => itemAgents(ledger, [issue]);

/* ---------- What a card shows: the ledger merged with Paseo snapshots ---------- */

// The part of a Paseo agent snapshot the board uses.
export type PaseoAgentInfo = {
  id: string; provider: string; model: string | null; status: string; requiresAttention: boolean; attentionReason: string | null;
  createdAt: string; labels: Record<string, string>;
};
export type AgentStatus = "running" | "idle" | "attention";
// open: "self" opens its own conversation, "overseer" the overseer's, null nothing.
export type CardAgent = {
  id: string; name: string; role: AgentRole; provider: AgentProvider; model: string | null; status: AgentStatus; since: string | null;
  open: "self" | "overseer" | null;
};

// Needs input: Paseo asks for a permission or reports an error (also an errored agent whose attention was cleared).
const statusOfSnapshot = (s: PaseoAgentInfo): AgentStatus =>
  (s.requiresAttention && (s.attentionReason === "permission" || s.attentionReason === "error")) || s.status === "error" ? "attention"
    : s.status === "running" ? "running" : "idle";

export const statusRank = (a: { status: AgentStatus }) => (a.status === "attention" ? 0 : a.status === "running" ? 1 : 2);
const rank = (a: { status: AgentStatus; role: AgentRole }) => statusRank(a) * 10 + AGENT_ROLES.indexOf(a.role);

// Merges the server's ledger agents with Paseo: a snapshot with the same id supplies status, provider and model;
// agents the engine labelled apm.repo=<owner/name>, apm.issue=<n> (or apm.pr=<n>) and apm.role=<role>
// (workflow/lib/engine/backend.mjs runLabels) join for the PR and any linked issues. Dedupe by id only (keeping past agents of the same role), and order: needs input, then running, then idle,
// by lifecycle and newest first, so when a row truncates the active agents stay visible.
// overseer: the engine's overseer agent (overseer.json agent); a ledger agent without a snapshot opens it while its
// snapshot resolves.
export function cardAgents(p: {
  repo: string; number: number; numbers?: number[];
  ledger: { id: string; role: string; status: "running" | "idle"; since: string | null; provider: string | null }[];
  snapshots: Map<string, PaseoAgentInfo>; overseer: string | null;
}): CardAgent[] {
  const byId = new Map<string, Omit<CardAgent, "name">>();
  for (const a of p.ledger) {
    if (!isAgentRole(a.role)) continue;
    const s = p.snapshots.get(a.id);
    const entry: Omit<CardAgent, "name"> = s
      ? { id: a.id, role: a.role, provider: providerOf(s.provider), model: s.model, status: statusOfSnapshot(s), since: a.since, open: "self" }
      : { id: a.id, role: a.role, provider: providerOf(a.provider), model: null, status: a.status, since: a.since, open: p.overseer && p.snapshots.has(p.overseer) ? "overseer" : null };
    const old = byId.get(a.id);
    if (!old || newer(entry, old)) byId.set(a.id, entry);
  }
  const refs = p.numbers?.length ? p.numbers : [p.number];
  const keys = new Set(refs.map(String));
  for (const s of p.snapshots.values()) {
    const role = s.labels["apm.role"];
    const mine = (s.labels["apm.repo"] ?? "").toLowerCase() === p.repo.toLowerCase();
    if (!mine || (!keys.has(s.labels["apm.issue"] ?? "") && !keys.has(s.labels["apm.pr"] ?? "")) || !role || !isAgentRole(role) || byId.has(s.id)) continue;
    byId.set(s.id, { id: s.id, role, provider: providerOf(s.provider), model: s.model, status: statusOfSnapshot(s), since: s.createdAt, open: "self" });
  }
  // Clash suffixes go by id, not by display order, so a name does not move when statuses change.
  const ids = [...byId.keys()].sort();
  const names = new Map(namesFor(ids).map((n, i) => [ids[i], n]));
  return [...byId.values()]
    .sort((x, y) => rank(x) - rank(y) || time(y.since) - time(x.since) || x.id.localeCompare(y.id))
    .map((a) => ({ ...a, name: names.get(a.id)! }));
}

// Issue cards show avatars in Working (current and past agents, so a stuck or ended agent stays visible), and in
// any other column when at least one agent is active (running or needs input); none when no agent has run.
export const issueCardAgents = (list: CardAgent[], inWorking: boolean): CardAgent[] =>
  inWorking || list.some((a) => a.status !== "idle") ? list : [];

// Up to 3 avatars; from 4 agents, the first 2 and a +N chip.
export const visibleAgents = <T>(list: T[]) => (list.length > 3 ? { shown: list.slice(0, 2), hidden: list.slice(2) } : { shown: list, hidden: [] as T[] });

const STATE_WORD: Record<AgentStatus, string> = { running: "running", idle: "idle", attention: "needs input" };
export const stateWord = (a: Pick<CardAgent, "status">) => STATE_WORD[a.status];
// "brave_turing, claude implementer for #28"; the provider is left out when unknown.
export const agentWho = (a: Pick<CardAgent, "name" | "provider" | "role">, ref: string) =>
  `${a.name}, ${a.provider === "other" ? "" : `${a.provider} `}${a.role} for ${ref}`;
export function agentLabel(a: CardAgent, ref: string, pressable: boolean): string {
  const state = a.status === "idle" ? "" : `, ${STATE_WORD[a.status]}`;
  // An agent without a conversation opens the overseer's, and the label says so.
  if (pressable) return a.open === "overseer" ? `Open the overseer's conversation for ${agentWho(a, ref)}${state}` : `Open ${agentWho(a, ref)}${state}`;
  return `${agentWho(a, ref)}${state}${a.open ? "" : ", no Paseo conversation"}`;
}
export const rowLabel = (list: CardAgent[], ref: string) =>
  `Agents on ${ref}: ${list.map((a) => `${a.name} ${a.role} ${STATE_WORD[a.status]}`).join(", ")}. Open`;

// The profile sheet's wording for the conversation button (issue #94): what it opens, or why there is nothing to open.
// An agent that has no Paseo snapshot (archived, deleted, or only in the run registry) leads to the engine's overseer agent, or to nothing.
export type ProfileAction = { kind: "open"; label: string; note: string | null } | { kind: "none"; note: string };
export function profileAction(a: Pick<CardAgent, "open">, pressable: boolean): ProfileAction {
  if (a.open && pressable) {
    return a.open === "overseer"
      ? { kind: "open", label: "Open overseer conversation", note: "This agent's own conversation is gone, so the button opens the overseer's, which answers the engine's decisions." }
      : { kind: "open", label: "Open conversation", note: null };
  }
  return { kind: "none", note: a.open ? "Paseo navigation is not available here." : "No Paseo conversation: the agent is archived or gone, or was never a Paseo agent." };
}
