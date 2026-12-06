// The overseer as a decision agent (03 section 3.5). The engine runs the loop; the overseer only answers decision
// requests and talks with the maintainer, so a small model is enough.
//
// When a decision is open and not yet sent, the engine briefs one overseer Paseo agent per repository:
//   1. the claiming session's own agent (overseer.json paseoAgentId, while the claim is fresh), else
//   2. the agent the engine created earlier (overseer.json agent), else
//   3. any live agent labelled apm.repo=<repo>, apm.role=overseer, else
//   4. a new one, on the active profile's overseer provider and model (`overseer.provider`, `overseer.model`,
//      `overseer.effort`), whose first prompt is the brief.
// A brief is short and self-contained: the rules in force (`apm-flow rules add`) and each open decision with its options
// and the `apm-flow decide` line to answer it. It is sent while the agent is idle (a busy agent gets it on a later
// tick), and each decision is sent once per agent. The answer is applied by the engine's route step (tick.mjs).
import { activeOverseer, editOverseer, readOverseer } from "../overseer.mjs";
import { modeFor, rolePolicy } from "../policy.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { describeDecision, markBriefed, openDecisions } from "./decisions.mjs";
import { toPaseo } from "./models.mjs";

export const overseerLabels = (repo) => ({ "apm.repo": repo, "apm.role": "overseer" });
const usable = (a) => a && !a.archived && !["closed", "error"].includes(a.status);
const busy = (a) => ["running", "initializing"].includes(a.status) || a.pendingPermissions > 0;

// The provider, model and thinking the overseer agent runs with: `overseer.*` from the effective config, else the
// planner's first provider and the provider's default model.
export function overseerChoice(config) {
  const provider = config.overseer?.provider || roleProviders(config, "planner")[0];
  const model = config.overseer?.model || "";
  const effort = config.overseer?.effort || "";
  const caps = rolePolicy(config, "overseer").caps;
  return { provider, model, effort, paseo: toPaseo(provider, model, effort), mode: modeFor(parseTarget(provider).provider, caps) };
}

// The maintainer's standing rules (runtime `rule` entries). An unreadable runtime layer gives none here; admission
// already refuses everything until it is fixed.
export function activeRules(store) {
  try {
    return store ? store.runtime({ kind: "rule" }) : [];
  } catch {
    return [];
  }
}

const ruleLine = (r) => `- ${r.id}: ${r.text}${r.scope ? ` (scope: ${r.scope})` : ""}${r.until ? ` (until ${r.until})` : ""}`;

// The brief: rules in force, then each decision on its own paragraph.
export function overseerBrief({ repo, rules = [], decisions = [] }) {
  return [
    `APM decisions for ${repo}.`,
    rules.length ? `Rules in force:\n${rules.map(ruleLine).join("\n")}` : "No standing rules.",
    ...decisions.map(describeDecision),
    "Answer each with its apm-flow decide line in the repository's checkout; the engine applies it. When the rules and the facts do not settle one, ask the maintainer and answer with what they say.",
  ].join("\n\n");
}

// The first prompt of a new overseer agent: its role, then the brief.
export function overseerPrompt({ repo, root, rules, decisions }) {
  return [
    `You are the APM overseer for ${repo}, working in ${root}. Use the apm-overseer skill.`,
    "The APM engine runs the delivery loop: it starts every worker, collects and publishes their reports, routes them and fills capacity. You start no worker and post no report. You answer the engine's decision requests with `apm-flow decide`, talk with the maintainer, and record their standing instructions with `apm-flow rules add`. Run each command as its own shell call.",
    overseerBrief({ repo, rules, decisions }),
  ].join("\n\n");
}

// The agent to brief: { handle, view } or null.
async function findOverseer(engine, backend, now) {
  const lock = readOverseer(engine.dir);
  const claim = activeOverseer(engine.dir, now);
  const handles = [claim?.paseoAgentId ? { kind: backend.kind, agentId: claim.paseoAgentId } : null, lock?.agent?.kind === backend.kind ? lock.agent : null].filter(Boolean);
  for (const h of handles) {
    let view = null;
    try {
      view = await backend.status(h);
    } catch {}
    if (usable(view)) return { handle: view.handle ?? h, view };
  }
  const listed = (await backend.list({ labels: overseerLabels(engine.repo) })).find(usable);
  return listed ? { handle: listed.handle, view: listed } : null;
}

// One pass: brief the overseer on every open decision it has not seen. Returns { agentId, briefed[], created } or
// { waiting: agentId } while the agent is busy, or null when there is nothing to send or no backend to send it on.
export async function briefOverseer(engine) {
  const pending = openDecisions(engine.dir).filter((d) => !d.briefed);
  if (!pending.length) return null;
  const kind = engine.launcher?.backend;
  const backend = kind ? engine.backends?.[kind] : null;
  if (!backend) return null;
  const now = engine.now();
  const rules = activeRules(engine.store);
  const found = await findOverseer(engine, backend, now);
  if (found && busy(found.view)) return { waiting: found.handle.agentId };
  let agentId;
  let created = false;
  if (found) {
    await backend.send(found.handle, overseerBrief({ repo: engine.repo, rules, decisions: pending }));
    agentId = found.handle.agentId;
  } else {
    const c = overseerChoice(engine.config);
    const handle = await backend.create({
      run: null, title: `[apm:overseer] ${engine.repo}`, cwd: engine.config.root, worktree: null, worktreeKey: null,
      prompt: overseerPrompt({ repo: engine.repo, root: engine.config.root, rules, decisions: pending }), outputSchema: null,
      provider: c.paseo.provider, model: c.paseo.model, thinking: c.paseo.thinking, mode: c.mode,
      labels: overseerLabels(engine.repo), metadata: { "apm.role": "overseer" },
      // Retry-safe for this brief; a later brief after the agent is gone makes a new one.
      idempotencyKey: `apm-overseer:${engine.repo}:${pending[0].id}`,
    });
    agentId = handle.agentId;
    created = true;
    editOverseer(engine.dir, (cur) => ({ ...(cur || {}), agent: { kind: backend.kind, agentId, at: new Date(now).toISOString() } }), now);
  }
  const briefed = markBriefed(engine.dir, pending.map((d) => d.id), agentId, now);
  return { agentId, briefed, created };
}
