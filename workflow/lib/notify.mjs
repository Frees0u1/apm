// The scheduled report (`apm-flow report`, schedule job `report`): a notification through `notify` when what needs the
// maintainer changes, and when the engine looks stalled. It polls GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import path from "node:path";
import { openDecisions } from "./engine/decisions.mjs";
import { readMergeQueue } from "./engine/merge-queue.mjs";
import { filesState } from "./engine/state/index.mjs";
import { engineStale, readHealth, readQueue } from "./engine/tick.mjs";
import { listBindings } from "./engine/implementers.mjs";
import { readReview } from "./engine/reviews.mjs";
import { listRuns } from "./engine/runs.mjs";
import { expandCommand } from "./providers.mjs";
import { readJson, stateDir, writeJson } from "./state.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";

export const sendNotify = (config, title, message) => {
  if (!config.notify.length) return;
  try {
    const [cmd, ...args] = expandCommand(config.notify, { title, message });
    execFileSync(cmd, args, { stdio: "ignore" });
  } catch (e) {
    ignore("a notification is best effort: a failing notify command must not stop the caller", e);
  }
};

export function report(config, gh, { force = false, dryRun = false, now = Date.now() } = {}) {
  const dir = stateDir(config.root);
  const file = path.join(dir, "report.json");
  const last = readJson(file, { key: "", at: 0 });
  const state = filesState(dir);
  const sum = summarize(scan(config, gh, { withUnanswered: true }), { queue: readMergeQueue(state), runs: listRuns(dir), queued: readQueue(dir), bindings: listBindings(state), reviews: (pr) => readReview(state, pr) ?? null, decisions: openDecisions(dir) });
  const key = JSON.stringify([sum.toAct, sum.awaitingReview.map((p) => p.number), sum.blocked.map((b) => b.number), sum.unanswered, sum.decisions.map((d) => d.id)]);
  const lines = [];
  if ((force || key !== last.key) && (force || now - last.at >= 10 * 60_000) && (force || needsUser(sum) || sum.toAct.length)) lines.push(formatSummary(sum));
  // The engine host ticks every repository; a stale engine.json with ready work means it stopped.
  const health = readHealth(dir);
  const stalled = sum.readyQueue > 0 && engineStale(health, now);
  if (stalled && now - (last.stallAt || 0) > 3 * 3600_000) lines.push(`The engine has not ticked ${health?.lastTick ? `since ${health.lastTick}` : "yet"} with ${sum.readyQueue} issue(s) ready: open the APM board in Paseo (apm-flow doctor names the fix).`);
  if (!lines.length) return null;
  const message = lines.join("\n");
  if (!dryRun) {
    sendNotify(config, needsUser(sum) ? "APM needs you" : "APM status", message.split("\n").slice(0, sum.decisions.length ? 4 : 3).join(" / "));
    writeJson(file, { key, at: now, stallAt: stalled ? now : last.stallAt || 0 });
  }
  return message;
}
