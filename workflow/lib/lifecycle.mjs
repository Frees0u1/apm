// The issue lifecycle, read from two sides: the `stateDiagram-v2` block in workflow/spec/states.md, and the moves the
// code makes (the board's table plus ENGINE_MOVES below). `compare` finds a move one side has and the other lacks;
// `chart` draws both with each edge marked. `START` is the diagram's `[*]`: no state label yet, or closed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STATES } from "./protocol.mjs";

export const START = "[*]";
const ANY = "*";

// Every place that sets an issue's state, one entry per call site, keyed by the `// lifecycle: <id>` tag next to it.
// `from` and `to` are state names, START, or ANY (every state and START). `pr` entries set a pull request's label:
// no issue edge. Targets chosen at run time (a prior state, `board.unblockTo`) are listed as every value they can take.
export const ENGINE_MOVES = {
  "tick-promote": { from: ["Backlog"], to: ["Ready"], note: "engine Backlog step" },
  "cli-promote": { from: ["Backlog"], to: ["Ready"], note: "apm-flow promote" },
  "cli-issue-state": {
    from: ["Ready", "PendingReview", "DesignReview", "Blocked"], to: ["Working"],
    note: "apm-flow issue-state accepts any move; these are the ones the skills make (the rest are listed under their own entries)",
  },
  "cli-issue-state-handover": { from: ["Working"], to: ["PendingReview", "DesignReview"], note: "apm-flow issue-state at a handover" },
  "cli-issue-state-ready": { from: ["Backlog", "Triage"], to: ["Ready"], note: "apm-flow issue-state, a maintainer or the supervisor hands work to an agent" },
  "cli-issue-state-reject": { from: ["PendingReview", "Working"], to: ["Triage"], note: "apm-flow issue-state after /reject" },
  "cli-issue-state-block": { from: [ANY], to: ["Blocked"], note: "apm-flow issue-state, the maintainer's manual block" },
  "cli-pr-label": { pr: true, note: "apm-flow pr-label" },
  "publish-handover": { from: ["Working", "DesignReview"], to: ["PendingReview", "DesignReview"], note: "the publisher after it posts an implementer's awaiting-approval or design-review report; DesignReview only moves on to PendingReview, for a PR that is no longer a draft" },
  "publish-handover-pr": { pr: true, note: "the publisher labels the PR the same way; the PR can be Working or have no state label, and with no label its draft state must match the handover" },
  "sync-handover-pr": { pr: true, note: "the engine tick labels a PR that is Working or has no state label like its issue when the issue is in DesignReview or PendingReview and the PR's draft state and newest phase marker match" },
  "planner-unblock": { from: ["Blocked"], to: ["Ready"], note: "a plan arrives on a Blocked issue" },
  "planner-split-block": { from: ["Backlog", "Triage", "Ready"], to: ["Blocked"], note: "a planner's split filed its children: the parent waits as a task breakdown" },
  "ask-restore": {
    from: ["Blocked"], to: ["Backlog", "Triage", "Ready", "Working", "DesignReview", "PendingReview"],
    note: "an answered ask card: the prior state, PendingReview for a PR, else board.unblockTo",
  },
  "stage-accept": { from: ["PendingReview"], to: ["Ready"], note: "an answered stage card: a stage merged outside APM's closing path, a planner plans the next one" },
  "stage-close": { from: ["PendingReview"], to: [START], note: "an answered stage card: close the issue" },
  "quota-restore": { from: ["Blocked"], to: ["Working", "DesignReview", "PendingReview"], note: "a quota block lifted" },
  drop: {
    from: ["Backlog", "Ready", "Working", "DesignReview", "PendingReview", "Blocked"], to: ["Triage"],
    note: "a drop answer on a stalled run: any state an issue with a run can be in",
  },
  "work-pause": { from: [ANY], to: ["Blocked"], note: "apm-flow work pause" },
  "work-resume": { from: ["Blocked"], to: ["PendingReview", "Ready"], note: "apm-flow work resume" },
  "work-handback": { from: ["Working"], to: ["PendingReview"], note: "apm-flow work handback, manual work with an open PR goes back to APM" },
  "work-handback-pr": { pr: true, note: "apm-flow work handback labels the PR PendingReview" },
  "work-close": { from: [ANY], to: [START], note: "apm-flow work close" },
  "work-close-pr": { pr: true, note: "apm-flow work close clears the PR's label" },
  "tracker-close": { from: [ANY], to: [START], note: "a tracker whose children are closed" },
  "merge-close": { from: [ANY], to: [START], note: "after the engine's merge" },
  "merge-stage": { from: ["PendingReview"], to: ["Ready"], note: "after the engine's merge of a PR that refers to its issue without closing it: a planner plans what is left" },
  "merge-close-pr": { pr: true, note: "the merged PR's label is cleared" },
  "merge-refused-pr": { pr: true, note: "a refused merge of a PR outside APM is labeled Blocked" },
};

const edgeKey = (from, to) => `${from} --> ${to}`;
const everyState = [START, ...STATES];

function expand(from, to) {
  const out = [];
  for (const f of from.includes(ANY) ? everyState : from) for (const t of to) if (f !== t) out.push([f, t]);
  return out;
}

// Edges of the diagram: [from, to] pairs. Throws when the block is missing.
export function parseSpecDiagram(md) {
  const block = /```mermaid\s*\n(stateDiagram-v2[\s\S]*?)```/.exec(md)?.[1];
  if (!block) throw new Error("no stateDiagram-v2 block");
  const edges = [];
  for (const line of block.split("\n")) {
    const m = /^\s*(\[\*\]|\w+)\s+-->\s+(\[\*\]|\w+)/.exec(line);
    if (m) edges.push([m[1], m[2]]);
  }
  if (!edges.length) throw new Error("the stateDiagram-v2 block has no edges");
  return edges;
}

// The board's three extra moves, read from the "On the board" paragraph: "any state to `Blocked`", "`A` to `B`"...
export function boardExceptions(md) {
  const para = /\*\*On the board\.\*\*([^\n]*)/.exec(md)?.[1];
  if (!para) throw new Error('no "On the board" paragraph');
  const steps = /plus three steps:([^.]*?)\. An issue/.exec(para)?.[1];
  if (!steps) throw new Error('the "On the board" paragraph no longer lists its three steps');
  const out = [];
  for (const m of steps.matchAll(/(any state|`(\w+)`) to `(\w+)`/g)) out.push([m[1] === "any state" ? ANY : m[2], m[3]]);
  if (out.length !== 3) throw new Error(`expected three board steps, found ${out.length}`);
  return out.flatMap(([f, t]) => expand([f], [t]));
}

// Every [from, to] the code makes, with who makes it: the board's table (`canMove`: also any state to Blocked) and
// ENGINE_MOVES. `board` is the table exported by shared/contracts.ts.
export function codeTransitions(board, engine = ENGINE_MOVES) {
  const edges = new Map();
  const add = (f, t, who) => edges.set(edgeKey(f, t), { from: f, to: t, by: [...(edges.get(edgeKey(f, t))?.by ?? []), who] });
  for (const [f, tos] of Object.entries(board)) for (const t of tos) add(f === "" ? START : f, t, "board");
  for (const [f, t] of expand([ANY], ["Blocked"])) add(f, t, "board");
  for (const [id, m] of Object.entries(engine)) if (!m.pr) for (const [f, t] of expand(m.from, m.to)) add(f, t, id);
  return [...edges.values()];
}

// missingInSpec: a code move the diagram lacks (and no board exception covers); missingInCode: a diagram edge no code makes.
export function compare(spec, code, exceptions = []) {
  const inSpec = new Set(spec.map(([f, t]) => edgeKey(f, t)));
  const inExc = new Set(exceptions.map(([f, t]) => edgeKey(f, t)));
  const inCode = new Set(code.map((e) => edgeKey(e.from, e.to)));
  return {
    missingInSpec: code.filter((e) => !inSpec.has(edgeKey(e.from, e.to)) && !inExc.has(edgeKey(e.from, e.to))),
    missingInCode: spec.filter(([f, t]) => !inCode.has(edgeKey(f, t))).map(([from, to]) => ({ from, to })),
  };
}

// A Mermaid chart of both sides. Edges in both are plain; code-only edges (the spec's exceptions) are marked
// "code", spec-only edges "spec".
export function chart(spec, code, exceptions = []) {
  const { missingInSpec, missingInCode } = compare(spec, code, exceptions);
  const inSpec = new Set(spec.map(([f, t]) => edgeKey(f, t)));
  const codeKeys = new Set(code.map((e) => edgeKey(e.from, e.to)));
  const gap = new Set(missingInSpec.map((e) => edgeKey(e.from, e.to)));
  const lines = ["stateDiagram-v2"];
  for (const [f, t] of spec) lines.push(`  ${f} --> ${t}: ${codeKeys.has(edgeKey(f, t)) ? "both" : "spec only"}`);
  for (const e of code) {
    const k = edgeKey(e.from, e.to);
    if (!inSpec.has(k)) lines.push(`  ${e.from} --> ${e.to}: ${gap.has(k) ? "code only" : "code (board step)"}`);
  }
  return `${lines.join("\n")}\n${missingInCode.length || missingInSpec.length ? "%% drift: see `npm test`\n" : ""}`;
}

// `// lifecycle: <id>` tags in workflow/lib, and the setState(…, STATES, …) lines with none beside them.
export function scanCallSites(root) {
  const tags = [];
  const untagged = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".mjs")) {
        const lines = readFileSync(p, "utf8").split("\n");
        lines.forEach((line, i) => {
          const tag = /\/\/ lifecycle: ([\w-]+(?:, [\w-]+)*)/.exec(line);
          if (tag) for (const id of tag[1].split(", ")) tags.push({ id, file: p, line: i + 1 });
          // A call may break across lines: STATES counts on the call's line or the next one.
          const call = /\bsetState\(/.test(line) && /\bSTATES\b/.test(`${line} ${lines[i + 1] ?? ""}`);
          if (call && !/\/\/ lifecycle: /.test(line) && !/\/\/ lifecycle: /.test(lines[i - 1] ?? "")) untagged.push({ file: p, line: i + 1 });
        });
      }
    }
  };
  walk(join(root, "workflow", "lib"));
  return { tags, untagged };
}
