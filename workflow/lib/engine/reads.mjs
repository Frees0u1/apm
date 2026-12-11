// The read-only `apm-flow engine` and `decide` views. Each returns { out } to print and throws an Error (exit 1;
// `usage: true` exits 2) when there is nothing to show, so the CLI only prints. The overseer works from these
// instead of reading the state directory by hand.
import path from "node:path";
import { readOverseer } from "../overseer.mjs";
import { readJson } from "../state.mjs";
import { attentionRuns, formatAsks, formatDecision, formatEngineStatus, formatRun } from "./cli.mjs";
import * as decisions from "./decisions.mjs";
import { pendingPermissions } from "./panel.mjs";
import { listRuns, readRun, RUN_STATES } from "./runs.mjs";
import * as signals from "./signals.mjs";
import { readEvents } from "./store.mjs";

export const ENGINE_READS = ["status", "runs", "asks", "run", "signals"];
const ENDED = ["recorded", "cancelled", "failed"];
const json = (v) => JSON.stringify(v, null, 2);
const fail = (message, usage = false) => Object.assign(new Error(message), { usage });

// `decide show <id>`: one decision, open or answered.
export function showDecision(dir, id, asJson) {
  if (!id) throw fail("<id> is required", true);
  const d = decisions.readDecision(dir, id);
  if (!d) throw fail(`no decision ${id}`);
  return { out: asJson ? json(d) : formatDecision(d) };
}

// `engine status|runs|asks|run|signals` (no subcommand is status). args: { flag, option, positional }.
export function engineRead(sub, dir, { flag, option, positional }, usageLine) {
  if (sub === "runs") {
    const states = option("--state", null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
    const bad = states?.filter((s) => !RUN_STATES.includes(s)) ?? [];
    if (bad.length || (states && !states.length)) throw fail(`unknown run state ${bad.join(", ") || "(none given)"}; valid: ${RUN_STATES.join(", ")}`);
    const runs = listRuns(dir).filter((r) => states ? states.includes(r.state) : flag("--all") || !ENDED.includes(r.state) || attentionRuns([r]).length);
    return { out: flag("--json") ? json(runs) : runs.length ? runs.map((r) => formatRun(r)).join("\n") : "no runs" };
  }
  if (sub === "asks") {
    const asks = pendingPermissions(listRuns(dir), readOverseer(dir)).sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    return { out: flag("--json") ? json(asks) : formatAsks(asks) };
  }
  if (sub === "run") {
    const id = positional(2)[0];
    const r = id ? readRun(dir, id) : null;
    if (!r) throw fail(id ? `no run ${id}` : usageLine, !id);
    const events = readEvents(dir, { run: id });
    if (flag("--json")) return { out: json({ run: r, events }) };
    return { out: `${formatRun(r)}\n${events.map((e) => `  ${e.at} ${e.kind}${e.to ? ` ${e.from ?? "-"} -> ${e.to}` : ""}${e.note ? ` (${e.note})` : ""}${e.by ? ` by ${e.by}` : ""}`).join("\n")}` };
  }
  if (sub === "signals") {
    const sigs = flag("--all") ? signals.allSignals(dir) : signals.pendingSignals(dir);
    return { out: flag("--json") ? json(sigs) : sigs.length ? sigs.map((x) => `${x.key}  ${x.text}${x.ack ? ` (acked by ${x.ack.by ?? "-"})` : ""}`).join("\n") : "no pending signals" };
  }
  const runs = listRuns(dir);
  return { out: flag("--json") ? json({ health: readJson(path.join(dir, "engine.json"), null), runs: runs.length, attention: attentionRuns(runs), signals: signals.pendingSignals(dir).length, decisions: decisions.openDecisions(dir) }) : formatEngineStatus(dir, runs) };
}
