// What `apm-flow supervisor start` prints after the claim: everything an supervisor session needs on one
// screen, from files the engine keeps (no GitHub scan when the snapshot covers it), so it returns in seconds.
// `supervisor checkpoint` closes a turn: it fails while a decision request is unanswered.
import { stateOf } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { describeEntry } from "../config/runtime.mjs";
import { describe as describeClaim, readSession } from "../supervisor-session.mjs";
import { formatSummary, scan, summarize } from "../status.mjs";
import { attentionRuns, formatEngineStatus, formatRun } from "./cli.mjs";
import { describeDecision, openDecisions } from "./decisions.mjs";
import { activeRules } from "./supervisor-agent.mjs";
import { readMergeQueue } from "./merge-queue.mjs";
import { formatQuota, readUsage } from "./quota.mjs";
import { ACTIVE_STATES, listRuns } from "./runs.mjs";
import { listBindings } from "./implementers.mjs";
import { readReview } from "./reviews.mjs";
import { readQueue } from "./tick.mjs";
import { filesState } from "./state/index.mjs";
import { readSnapshot, snapshotAge, snapshotGh } from "./snapshot.mjs";
import { listWaits } from "./waits.mjs";

const section = (title, lines, empty) => (lines.length ? `${title}\n${lines.map((l) => `  ${l}`).join("\n")}` : `${title}  ${empty}`);

// opts: { config (effective; config.v2 names the profile), dir, store, claim (claimSupervisor's result), gh, preflight
// ({ results } or null), now }.
export function supervisorStart({ config, dir, state = filesState(dir), store, claim, gh = null, preflight = null, now = Date.now() }) {
  const out = [];
  out.push(`supervisor ${claim.lock.id} online${claim.resumed ? " (claim refreshed)" : ""}${claim.other ? `; took over from ${describeClaim(claim.other, now)}` : ""}. Refresh with apm-flow supervisor claim --id ${claim.lock.id}; release with apm-flow supervisor release ${claim.lock.id}.`);
  const v2 = config.v2 || {};
  out.push(`Profile      ${v2.profile?.name ?? "(none)"}${v2.revision ? `, revision ${v2.revision}` : ""} (apm-flow profile ls; switch this repository with apm-flow profile use <name> --repo <owner/repo>; without --repo it sets the default profile)`);
  const runs = listRuns(stateOf(dir));
  out.push(formatEngineStatus(dir, runs, now));
  const lock = readSession(dir);
  out.push(`Briefs       ${lock?.paseoAgentId ? `to this session's agent ${String(lock.paseoAgentId).slice(0, 8)}` : lock?.agent ? `to the engine's supervisor agent ${String(lock.agent.agentId).slice(0, 8)}` : "to an supervisor agent the engine starts at the first decision"}`);
  if (preflight) {
    const bad = preflight.results.filter((r) => !r.ok);
    out.push(bad.length ? section("Preflight", bad.map((r) => `${r.level === "warn" ? "warn" : "FAIL"} ${r.id}: ${r.detail}${r.fix ? ` (fix: ${r.fix})` : ""}`), "") : "Preflight    ok");
  }
  out.push(section("Quota", formatQuota(config, readUsage(dir), providerPauses(store), now), "none"));
  let entries = [];
  try {
    entries = store ? store.runtime() : [];
  } catch (e) {
    out.push(`Runtime      unreadable: ${e.message} (admission refuses everything until it is fixed)`);
  }
  out.push(section("Rules", activeRules(store).map(describeEntry), "none (apm-flow rules add <text> records one)"));
  const others = entries.filter((e) => ["pause", "hold", "defer", "override"].includes(e.kind));
  if (others.length) out.push(section("Runtime", others.map(describeEntry), ""));
  out.push(section("Open decisions", openDecisions(stateOf(dir)).map(describeDecision), "none"));
  const live = runs.filter((r) => ACTIVE_STATES.includes(r.state));
  out.push(section("Runs", live.map((r) => formatRun(r, now)), "none running"));
  const attention = attentionRuns(runs);
  if (attention.length) out.push(section("Runs needing attention", attention.map((r) => formatRun(r, now)), ""));
  const snap = readSnapshot(dir);
  if (snap && gh) {
    const sum = summarize(scan(config, snapshotGh(gh, snap), { withUnanswered: true }), { queue: readMergeQueue(state), runs, queued: readQueue(dir), bindings: listBindings(state), reviews: (pr) => readReview(state, pr) ?? null, decisions: openDecisions(dir), waits: listWaits(dir, state) });
    out.push(`Summary      from the snapshot ${Math.round(snapshotAge(snap, now) / 1000)}s old\n${formatSummary(sum)}`);
  } else out.push("Summary      no snapshot yet: the engine has not ticked (open the APM board in Paseo; apm-flow status scans GitHub)");
  return out.join("\n\n");
}

// { <provider>: why } for every provider pause in the runtime layer.
function providerPauses(store) {
  const out = {};
  try {
    for (const e of store ? store.runtime({ kind: "pause" }) : []) if (e.provider) out[e.provider] ??= `${e.reason || "no reason"}${typeof e.until === "string" ? ` until ${e.until}` : ""}, by ${e.by}`;
  } catch (err) {
    ignore("unreadable runtime records: no provider is shown as paused", err);
  }
  return out;
}

// `apm-flow supervisor checkpoint`: { ok, out }. Not ok while a decision request is open.
export function checkpoint(dir) {
  const open = openDecisions(stateOf(dir));
  if (!open.length) return { ok: true, out: "checkpoint: no open decision; the engine runs the rest" };
  return { ok: false, out: `checkpoint: ${open.length} decision(s) unanswered; answer each before ending the turn:\n${open.map(describeDecision).join("\n")}` };
}
