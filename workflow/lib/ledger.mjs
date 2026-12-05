// The agents.md ledger and what keeps it true. A line says an agent is running until its report replaces it, so a line
// that nothing replaces is a ghost: the board draws a running agent that is not there, and the merge lock's fleet hold
// (mergelock.mjs) waits for it. Three things kept producing ghosts (PR #86's verifier, PR #72's lander):
//   1. a key mismatch: `report start --pr <n>` wrote `PR #<n>` while the verifier's report was recorded on the issue's
//      line (`#<issue>`), so the running line was never replaced. refFor gives both the same key.
//   2. a finished agent nobody recorded: its report is on GitHub, the shared truth, but the ledger said running. A
//      running line is now due as soon as a trusted report of its role is newer than it (reportedSince), whether or not
//      a process is known.
//   3. a target that went away or an agent that cannot still be running: healLedger closes those lines.
import fs from "node:fs";
import path from "node:path";
import { LEDGER_MUTEX, withMutex } from "./overseer.mjs";
import { pidAlive, selectReport, extractReport } from "./report.mjs";

const LINE = /^(PR #|#)(\d+) (\S+) (\S+) -> (\S+) · since (\S+)/;
// { ref, number, pr, role, status, next, since, id, provider, run, pid } or null.
export function parseLedgerLine(line) {
  const m = LINE.exec(line || "");
  if (!m) return null;
  return {
    ref: `${m[1]}${m[2]}`, number: Number(m[2]), pr: m[1] === "PR #", role: m[3], status: m[4], next: m[5], since: m[6],
    id: / · id:(\S+)/.exec(line)?.[1] ?? null, provider: / · provider:(\S+)/.exec(line)?.[1] ?? null, run: / · run:(\S+)/.exec(line)?.[1] ?? null, pid: Number(/ · pid:(\d+)/.exec(line)?.[1]) || null,
  };
}

// The issue an agent PR belongs to, from its branch name (branchPrefix<n>), or null (a stand-alone PR).
export function issueOfPr(config, gh, pr) {
  const head = gh.json("pr", "view", String(pr), "--json", "headRefName")?.headRefName ?? "";
  const n = head.startsWith(config.branchPrefix) ? head.slice(config.branchPrefix.length) : "";
  return /^\d+$/.test(n) ? Number(n) : null;
}

// The ledger key of an agent working on an issue or a PR: `#<issue>`, also for the PR of an issue's branch (the
// verifier works on the PR, but its line and its recorded report belong to the issue), else `PR #<pr>`.
export function refFor(config, gh, { issue = null, pr = null }) {
  if (issue) return `#${issue}`;
  const n = pr ? issueOfPr(config, gh, pr) : null;
  return n ? `#${n}` : `PR #${pr}`;
}

// The newest trusted report of the agent's role posted after its line started, or null. For an issue it reads the
// issue's thread and its agent PR's; for a stand-alone PR the PR's.
export function reportedSince(config, gh, agent) {
  try {
    let items = gh.issueItems(agent.number);
    if (!agent.pr) {
      const prs = gh.json("pr", "list", "--head", `${config.branchPrefix}${agent.number}`, "--state", "all", "--json", "number") || [];
      for (const p of prs) items = items.concat(gh.issueItems(p.number));
    }
    // The same selection `report parse` uses: this agent's role, posted since its line started, and its run when known.
    const body = selectReport(items, config, { role: agent.role, since: agent.since, run: agent.run });
    const report = body ? extractReport(body, { lenient: true }).report : null;
    if (!report) return null;
    return { at: items.find((i) => i.body === body)?.at, r: report };
  } catch {
    // A failed GitHub call is "not known": it never closes a line or ends a watch.
    return null;
  }
}

// Closes the ledger's ghosts. deps: { alive(pid), issueOfPr(pr), closed(ref) (the issue or PR is closed or merged),
// reported(agent) (its report is on GitHub: it stays, due to be recorded and routed by the overseer),
// now, ttlMs (no agent runs longer than this) }. Returns { text, notes }.
export function healLedger(text, { alive, issueOfPr: issueOf, closed, reported = () => false, now = Date.now(), ttlMs }) {
  const notes = [];
  let lines = String(text || "").split("\n").filter((l) => l.trim());
  const at = new Date(now).toISOString();
  const since = (l) => Date.parse(parseLedgerLine(l)?.since);
  // 1. Lines keyed by an agent PR (`PR #86 verifier`, written by an older `report start --pr`) move to the issue's key,
  // and are dropped when the issue's line for that role is newer.
  for (const line of [...lines]) {
    const p = parseLedgerLine(line);
    if (!p || !p.pr) continue;
    const issue = issueOf(p.number);
    if (!issue) continue;
    const key = `#${issue} ${p.role} `;
    const other = lines.find((l) => l.startsWith(key));
    lines = lines.filter((l) => l !== line);
    if (other && since(other) >= since(line)) {
      notes.push(`${p.ref} ${p.role}: dropped, its report is on #${issue} (${parseLedgerLine(other).status})`);
    } else {
      lines = [...lines.filter((l) => l !== other), line.replace(`${p.ref} `, `#${issue} `)];
      notes.push(`${p.ref} ${p.role}: moved to #${issue}`);
    }
  }
  // 2. A running line that cannot be running: its process is gone, its issue or PR is closed, or it is older than the
  // longest a run may take (subagents have no pid to look at).
  lines = lines.map((line) => {
    const p = parseLedgerLine(line);
    if (!p || p.status !== "running") return line;
    if (p.pid && alive(p.pid)) return line;
    if (reported(p)) return line;
    const age = now - Date.parse(p.since);
    const why = closed(p.ref) ? ["closed", "none", "its issue or PR is closed"] : ttlMs && age > ttlMs ? ["lost", "retry", `no report after ${Math.round(age / 3600_000)} h`] : null;
    if (!why) return line;
    notes.push(`${p.ref} ${p.role}: running -> ${why[0]} (${why[2]})`);
    return `${p.ref} ${p.role} ${why[0]} -> ${why[1]} · since ${at}${p.id ? ` · id:${p.id}` : ""}${p.provider ? ` · provider:${p.provider}` : ""}`;
  });
  return { text: lines.length ? lines.join("\n") + "\n" : "", notes };
}

// Reads agents.md, heals it and writes it back atomically under the ledger mutex (the one `report start` and
// `report parse --record` use). The lookups run before the lock is taken; when the file changed meanwhile nothing is
// written and the next call heals again. Returns the notes (what was closed or moved).
export function syncLedger(dir, config, gh, { alive = pidAlive, now = Date.now() } = {}) {
  const file = path.join(dir, "agents.md");
  const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (!old.trim()) return [];
  const state = new Map();
  const closed = (ref) => {
    const n = ref.replace(/^\D+/, "");
    if (!state.has(n)) {
      try {
        state.set(n, gh.json("api", `repos/{owner}/{repo}/issues/${n}`)?.state === "closed");
      } catch {
        state.set(n, false);
      }
    }
    return state.get(n);
  };
  const ttlMs = (config.dispatch?.timeoutMinutes || 0) * 60_000;
  const healed = healLedger(old, {
    alive, now, ttlMs, closed, reported: (a) => Boolean(reportedSince(config, gh, a)),
    issueOfPr: (n) => {
      try {
        return issueOfPr(config, gh, n);
      } catch {
        return null;
      }
    },
  });
  if (healed.text === old) return [];
  withMutex(dir, now, () => {
    if ((fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "") !== old) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, healed.text);
    fs.renameSync(tmp, file);
  }, LEDGER_MUTEX);
  return healed.notes;
}
