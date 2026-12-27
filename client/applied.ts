// Every board write (an issue move, a reply that unblocks, Start, a Manual toggle, a review card's Approve / Accept /
// approve-as-comment) is recorded here and laid over the server's list when the board renders, until the server shows
// its result (or the item is gone, or the write was refused, or it is older than the data can lag). The query cache keeps
// only what the server says, so a refetch that is still behind cannot bring a card back. Pure and node-importable
// (no react-native), so test/applied.test.ts runs it.
//
// A record is one write on one field of one item (an issue's state or Manual flag, a PR's action or Manual flag): it
// says what the server showed before (`from`) and what it must show (`to`). Writes on different fields do not touch
// each other; several on one field are kept in order, the newest shown, and a refusal removes only its own.
import type { Issue, Pr } from "../shared/contracts.ts";

export type PrActKind = "accept" | "own" | "approve" | "revise";
// `body` is the message of a revise (Request changes): Retry resends it.
export type PrAct = { kind: PrActKind; headSha: string; body?: string };
export type PrList = { prs: Pr[]; errors: { repo: string; message: string }[]; supervisors: { repo: string; agentId: string }[] };
export type IssueList = { issues: Issue[] };

// One mutation key per PR, so the error outlives the card: a card that moves to Pending merge and back remounts.
export const prActKey = (repo: string, number: number) => ["apm", "pr-act", repo, number] as const;

// What the board shows once the action has landed: Approve and the own comment put the PR in Pending merge; Accept
// makes the design ready and its label Working, which prColumn puts in Working; Revise puts it in the revise column
// (the server's `revise` or `working` after the engine moved the label both count, and `resolve` settles the record
// once the column left its start). In flight shows each such PR with the stage of its act (client/in-flight.ts).
export function optimisticPr(pr: Pr, kind: PrActKind): Pr {
  return kind === "accept" ? { ...pr, draft: false, column: "working" } : kind === "revise" ? { ...pr, column: "revise" } : { ...pr, column: "merge" };
}

// The server data is behind for as long as the engine's cached snapshot can be (server/agents.ts: 15 minutes).
export const APPLIED_TTL_MS = 15 * 60_000;

type Val = string | boolean | null;
type Rec = { id: number; at: number; from: Val; to: Val; head?: string; kind?: PrActKind };
type Field = "state" | "manual" | "act";
type Stack = { on: "issue" | "pr"; field: Field; item: string; recs: Rec[] };

const itemKey = (x: { repo: string; number: number }) => `${x.repo}#${x.number}`;
const actVal = (p: Pr) => `${p.column}|${p.draft}`;
const read = (field: Field, x: Issue | Pr): Val =>
  field === "state" ? (x as Issue).state : field === "manual" ? x.manual : actVal(x as Pr);
const apply = <T extends Issue | Pr>(field: Field, x: T, r: Rec): T => {
  if (field === "state") return { ...x, state: r.to as string | null };
  if (field === "manual") {
    const next = { ...x, manual: r.to as boolean };
    // The server computed managed with the previous Manual flag.
    if ("managed" in next) delete next.managed;
    return next;
  }
  return { ...optimisticPr(x as Pr, r.kind!), optimistic: r.kind! } as unknown as T;
};

// The records still to be shown over what the server shows now (`s`): the server showing a record's result settles it and
// every older one; showing neither the start nor a result means it moved on by itself, so nothing is shown; an expired
// record or a PR action on another head no longer counts. An approve/own record settles once the server shows the merge
// column; the transitional For you row after that is kept by the shared placement (shared/review-placement.mjs), which
// holds an approved PR in the merge column while the engine snapshot still predates the approval (head-matched
// awaiting-approval / stale-approval hold), until the engine
// queues the head or records the merge, the head moves, the PR leaves, placement moves it to revise/working, a refusal
// drops it, or the record expires.
function resolve(recs: Rec[], s: Val, now: number, head?: string): Rec[] {
  let live = recs.filter((r) => now - r.at < APPLIED_TTL_MS && (r.head === undefined || r.head === head));
  const k = live.map((r) => r.to).lastIndexOf(s);
  if (k >= 0) live = live.slice(k + 1);
  return live.length && live[0].from !== s ? [] : live;
}

export function createApplied() {
  const stacks = new Map<string, Stack>();
  const listeners = new Set<() => void>();
  let version = 0;
  let nextId = 1;
  const changed = () => { version++; listeners.forEach((f) => f()); };
  const put = (on: "issue" | "pr", field: Field, x: { repo: string; number: number }, r: Omit<Rec, "id" | "at">, now: number) => {
    const key = `${on}:${field}:${itemKey(x)}`;
    const id = nextId++;
    const s = stacks.get(key) ?? { on, field, item: itemKey(x), recs: [] };
    s.recs.push({ ...r, id, at: now });
    stacks.set(key, s);
    changed();
    return id;
  };
  const overlay = <T extends Issue | Pr>(on: "issue" | "pr", items: T[], now: number): T[] => {
    if (!stacks.size) return items;
    const moved: { out: T; id: number }[] = [];
    const rest = items.map((x) => {
      let out = x;
      let id = 0;
      for (const field of FIELDS[on]) {
        const s = stacks.get(`${on}:${field}:${itemKey(x)}`);
        const live = s && resolve(s.recs, read(field, x), now, (x as Pr).headSha);
        if (!live?.length) continue;
        out = apply(field, out, live.at(-1)!);
        if (on === "issue" && field === "state") id = live.at(-1)!.id;
      }
      if (id) moved.push({ out, id });
      return id ? null : out;
    });
    if (!moved.length) return rest as T[];
    // An issue with a live optimistic state write goes to the tail, in move order, so its card lands at the end of the
    // target column (the server list orders the columns, and a card at the head would jump to the top) until the server settles.
    return [...(rest.filter((x) => x) as T[]), ...moved.sort((a, b) => a.id - b.id).map((m) => m.out)];
  };
  const settle = (on: "issue" | "pr", items: (Issue | Pr)[], now: number, covered?: string[]) => {
    const byKey = new Map(items.map((x) => [itemKey(x), x]));
    const cover = covered && new Set(covered.map((r) => r.toLowerCase()));
    let any = false;
    for (const [k, s] of stacks) {
      if (s.on !== on) continue;
      // An answer that does not cover the item's repository says nothing about it: "not in the answer" is not "gone".
      if (cover && !cover.has(s.item.slice(0, s.item.lastIndexOf("#")).toLowerCase())) continue;
      const x = byKey.get(s.item);
      const live = x ? resolve(s.recs, read(s.field, x), now, (x as Pr).headSha) : [];
      if (live.length === s.recs.length) continue;
      any = true;
      if (live.length) s.recs = live; else stacks.delete(k);
    }
    if (any) changed();
  };
  return {
    subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f); },
    version: () => version,
    // A write starts: the card shows its result from now on. Each returns the id that `drop` takes.
    state: (i: { repo: string; number: number }, from: string | null, to: string | null, now = Date.now()) => put("issue", "state", i, { from, to }, now),
    issueManual: (i: { repo: string; number: number }, manual: boolean, now = Date.now()) => put("issue", "manual", i, { from: !manual, to: manual }, now),
    prManual: (p: { repo: string; number: number }, manual: boolean, now = Date.now()) => put("pr", "manual", p, { from: !manual, to: manual }, now),
    prAct: (p: Pr, act: PrAct, now = Date.now()) => put("pr", "act", p, { from: actVal(p), to: actVal(optimisticPr(p, act.kind)), head: act.headSha, kind: act.kind }, now),
    // The write was refused: its record goes. True when that changes what the card shows (it was the newest on its field);
    // an older write refused under a newer one leaves the card as it is, and the newer one now starts from where the older did.
    drop(id: number | undefined): boolean {
      for (const [k, s] of stacks) {
        const at = s.recs.findIndex((r) => r.id === id);
        if (at < 0) continue;
        const [gone] = s.recs.splice(at, 1);
        const newest = at === s.recs.length;
        if (!newest) s.recs[at].from = gone.from;
        if (!s.recs.length) stacks.delete(k);
        changed();
        return newest;
      }
      return false;
    },
    // The PRs of one repository with a PR action still shown over the server list (Approve, own approval, Accept, Request
    // changes), each with the kind of its newest live action: the For you model leaves their review cards out until the PR
    // list settles the record, and In flight shows them at the action's stage meanwhile (client/RepoEngines.tsx).
    // shortcut: no head check here (a For you item has no head); settlePrs drops a record whose head moved.
    actedPrs(repo: string, now = Date.now()): Map<number, PrActKind> {
      const out = new Map<number, PrActKind>();
      const want = repo.toLowerCase();
      for (const s of stacks.values()) {
        const live = s.on === "pr" && s.field === "act" ? s.recs.filter((r) => now - r.at < APPLIED_TTL_MS) : [];
        if (!live.length) continue;
        const at = s.item.lastIndexOf("#");
        if (s.item.slice(0, at).toLowerCase() === want) out.set(Number(s.item.slice(at + 1)), live.at(-1)!.kind!);
      }
      return out;
    },
    // The server data with the recorded writes laid over it.
    overlayIssues: <T extends IssueList>(list: T, now = Date.now()): T => (stacks.size ? { ...list, issues: overlay("issue", list.issues, now) } : list),
    overlayPrs: <T extends { prs: Pr[] }>(list: T, now = Date.now()): T => (stacks.size ? { ...list, prs: overlay("pr", list.prs, now) } : list),
    // Forgets the writes the server data has caught up with, or that no longer apply (result shown, moved on, head moved,
    // item gone, expired): a later change on the server, such as a dismissed approval, then shows as it is.
    // `covered`: the repositories the answer covers; the records of any other repository stay. Without it, every record counts.
    settleIssues: (list: IssueList, now = Date.now(), covered?: string[]) => settle("issue", list.issues, now, covered),
    settlePrs: (list: { prs: Pr[]; repos?: string[] }, now = Date.now(), covered = list.repos) => settle("pr", list.prs, now, covered),
  };
}

const FIELDS: Record<"issue" | "pr", Field[]> = { issue: ["state", "manual"], pr: ["act", "manual"] };

export const applied = createApplied();
