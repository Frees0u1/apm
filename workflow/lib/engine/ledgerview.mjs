// agents.md as a rendered view of the run registry (03 section 3.2). The registry is the truth for runs the engine (or
// `apm-flow spawn`) started; agents.md keeps being written so the board, `status`, `watch` and the merge lock's fleet
// wait read those runs exactly as before. Lines written by the older paths (report start, report parse --record) are
// left alone unless a run of the same key is newer.
import fs from "node:fs";
import path from "node:path";
import { LEDGER_MUTEX } from "../overseer.mjs";
import { parseLedgerLine } from "../ledger.mjs";
import { recordLine } from "../report.mjs";
import { ACTIVE_STATES, ledgerEntry, ledgerRuns, listRuns, refOf } from "./runs.mjs";
import { locked } from "./store.mjs";

// The time a run's line carries in `since`: its start while it runs (report parse reads reports posted after it), the
// last change once it ended.
const sinceOf = (r) => (ACTIVE_STATES.includes(r.state) || r.state === "ended" ? r.times?.started || r.times?.starting || r.times?.admitted : r.times?.updated);

// Pure: the agents.md text with each run's newest line applied. Returns { text, changed: [keys] }.
export function renderLedger(text, runs) {
  let out = String(text || "");
  const changed = [];
  for (const r of ledgerRuns(runs)) {
    const key = `${refOf(r)} ${r.role} `;
    const line = out.split("\n").find((l) => l.startsWith(key));
    const old = parseLedgerLine(line);
    const since = sinceOf(r);
    // A line from another path that is newer than this run wins (e.g. a report recorded by hand after the run), and so
    // does any line, of this run or not, written after the run last changed (e.g. `report parse --record`'s
    // `invalid -> resend` before the registry followed): the view never reverts an outcome another path recorded.
    if (old && old.run !== r.run && Date.parse(old.since) > Date.parse(since)) continue;
    if (old && Date.parse(old.since) > Date.parse(r.times?.updated)) continue;
    // A miss recorded on this run's line stands until the run has an outcome of its own (a report, a miss, an end state).
    if (old && old.run === r.run && ["invalid", "stuck"].includes(old.status) && !r.result && !r.delivery?.miss && ["queued", "starting", "running", "waiting", "ended"].includes(r.state)) continue;
    const next = recordLine(out, ledgerEntry(r), since);
    const nextLine = next.split("\n").find((l) => l.startsWith(key));
    if (nextLine === line) continue;
    out = next;
    changed.push(key.trim());
  }
  return { text: out, changed };
}

// Applies the registry to agents.md under the ledger mutex. Returns the keys whose line changed.
export function syncLedgerView(dir, { runs = listRuns(dir) } = {}) {
  if (!runs.length) return [];
  const file = path.join(dir, "agents.md");
  return locked(dir, LEDGER_MUTEX, () => {
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const { text, changed } = renderLedger(old, runs);
    if (text !== old) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    }
    return changed;
  });
}
