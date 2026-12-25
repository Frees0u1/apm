// A PR with no implementer agent that APM ever started (a maintainer wrote it in Manual mode and handed it back) gets a
// turn: a verifier fail, a red CI, a conflict or maintainer feedback. The engine starts no agent for it by itself. It
// opens one maintainer-only ask card per issue: "start a new agent" or "I do it myself" (Manual again). asks.mjs carries
// the answer out; queue.mjs dispatchTurns holds the events while the card is open (spec: workflow/spec/engine.md).
import { assertPublicText } from "../../../server/github-privacy.mjs";
import { firstLine as errorLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { hasManualLabel, marker } from "../protocol.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { apmProviderId, BYPASS_MODES, providerFor } from "../providers/index.mjs";
import { allDecisions, dismissDecisions, markApplied, markStep, readDecision, reopenDecision, requestDecision } from "./decisions.mjs";
import { approveReplacement, bindAgent, dropStale, eventFromJob, listBindings, planTurn, postEvent, readBinding, sourceOf } from "./implementers.mjs";
import { isInside } from "../paths.mjs";
import { defaultGit, findIssueWorktree, listWorktrees, sameFolder } from "./worktrees.mjs";
import { hasHandle, listRuns } from "./runs.mjs";
import { engineState } from "./state/index.mjs";

export const HANDBACK_ROLE = "handback";
// The key prefix of the `implement` event `work handback` posts for a Working issue with no PR.
export const HANDBACK_EVENT = "handback:";
const MINE = "mine";
const MAX_SUGGESTED = 4;
// Whether a binding was handed back by a maintainer (work handback): a session of theirs is bound, or the event waits.
export const handedBack = (b) => b?.agent?.external === true || Boolean(b?.inbox?.some((e) => String(e.key).startsWith(HANDBACK_EVENT)));
// Whether a `work handback --no-agent` event waits and nobody was chosen yet: no external session, no approved replacement.
// The maintainer's word is then needed even when APM worked on the issue before.
export const handbackWaits = (b) => Boolean(b?.inbox?.some((e) => String(e.key).startsWith(HANDBACK_EVENT))) && b.agent?.external !== true && !b.replaceApproved;
export const isHandbackCard = (d) => d.kind === "ask" && d.context?.role === HANDBACK_ROLE;
export const handbackKey = (issue, firstEvent) => `ask:handback:issue-${issue}@${firstEvent}`;

const firstLine = (text) => {
  const s = String(text ?? "").split("\n").find((l) => l.trim()) ?? "";
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 100 ? `${t.slice(0, 99)}…` : t;
};

// Whether the issue's next turn needs the maintainer's consent for a new agent: the binding has no agent, the engine never
// began a turn or bound a session on it, no approval stands, and no implementer run of the issue ever had an agent handle
// (an orphan record has none). An issue the engine started never needs it.
export function needsHandbackConsent(b, runs = []) {
  if (!b || b.agent?.agentId || b.replaceApproved) return false;
  if ((b.history ?? []).some((h) => h.what === "bind" || h.what === "turn")) return false;
  return !runs.some((r) => r.role === "implementer" && r.ref?.issue === b.issue && hasHandle(r.backend));
}

// An agent APM started: a run's agent (apm.run) or the supervisor's (apm.role, apm.repo), in labels or metadata.
const isApmAgent = (a) => ["apm.run", "apm.role", "apm.repo"].some((k) => a.labels?.[k] || a.metadata?.[k]);
const backendOf = (engine) => engine.backends?.[engine.launcher?.backend];
const gitOf = (engine) => engine.git ?? defaultGit;

// The agents the card offers: not archived, not started by APM, working in the issue's linked worktree. A list that
// fails gives none (the card keeps new, manual and mine).
export async function suggestAgents(engine, issue) {
  const backend = backendOf(engine);
  if (!backend || typeof backend.list !== "function") return [];
  try {
    const wt = findIssueWorktree(gitOf(engine), engine.config.root, engine.config.branchPrefix, issue);
    if (wt?.kind !== "linked") return [];
    const agents = await backend.list({ labels: {} });
    return agents.filter((a) => !a.archived && !isApmAgent(a) && a.handle?.agentId && sameFolder(a.handle.cwd, wt.path)).slice(0, MAX_SUGGESTED)
      .map((a) => ({ option: `agent-${a.handle.agentId}`, agentId: a.handle.agentId, title: a.title ?? null }));
  } catch (e) {
    ignore("the agent list failed: the card has no suggestions", e);
    return [];
  }
}

// Why the engine refuses agent `agentId` as the implementer of `issue`, or null when it takes it (and the agent's view).
// Every check fails closed: a person typed the ID.
export async function checkExternal(engine, agentId, issue) {
  const backend = backendOf(engine);
  if (!backend) return { reason: "no agent backend is configured" };
  if (!agentId) return { reason: "no agent ID was given" };
  let view;
  try {
    view = await backend.status({ kind: backend.kind, agentId });
  } catch (e) {
    return { reason: `the backend could not look up agent ${agentId}: ${errorLine(e)}` };
  }
  if (!view) return { reason: `agent ${agentId} was not found` };
  if (view.archived) return { reason: `agent ${agentId} is archived` };
  if (isApmAgent(view)) return { reason: `agent ${agentId} was started by APM (it carries an apm.* label or metadata)` };
  const cwd = view.handle?.cwd ?? null;
  let trees = [];
  try {
    trees = listWorktrees(gitOf(engine), engine.config.root);
  } catch (e) {
    ignore("git cannot list the worktrees: only the repository root counts", e);
  }
  if (!cwd || !(isInside(cwd, engine.config.root, { real: true }) || trees.some((t) => !t.prunable && isInside(cwd, t.path, { real: true })))) return { reason: `agent ${agentId} works outside this repository (${cwd ?? "no folder"})` };
  const allowed = roleProviders(engine.config, "implementer").map((t) => parseTarget(t).provider);
  // Paseo names some providers differently from APM (antigravity is agy): the check and the pin use the APM id.
  const provider = view.provider ? apmProviderId(view.provider) : null;
  if (!provider || !allowed.includes(provider)) return { reason: `agent ${agentId} runs ${view.provider ?? "an unknown provider"}, which the active profile does not use for implementers (${allowed.join(", ")})` };
  if (providerFor(provider)?.launchOptions) return { reason: `agent ${agentId} runs ${provider}, whose sandbox is set when a session is created: the engine cannot confirm the sandbox of a session it did not create` };
  if (BYPASS_MODES.has(view.modeId)) return { reason: `agent ${agentId} is in the bypass mode ${view.modeId}: switch it to a mode that asks for approval first` };
  const other = listBindings(engine.state).find((x) => x.agent?.agentId === agentId && x.issue !== issue);
  if (other) return { reason: `agent ${agentId} is already the implementer of #${other.issue}` };
  return { view: { ...view, provider } };
}

// Opens the card for the waiting events (once per issue while one is open). Returns the decision.
export async function holdForHandback(engine, b, prObj, events, now = engine.now()) {
  const st = engineState(engine);
  // An answered card not yet applied still stands: a failed apply is retried next tick, and no second card opens.
  const open = allDecisions(st).find((d) => isHandbackCard(d) && d.ref?.issue === b.issue && ["open", "answered"].includes(d.status));
  if (open) return open;
  const list = events.map((e) => `- ${e.kind} (${e.source}): ${firstLine(e.text) || "no text"}`).join("\n");
  const pr = prObj?.number ?? b.pr ?? null;
  const suggestions = await suggestAgents(engine, b.issue);
  // Another tick may have opened the card while the list was read.
  const raced = allDecisions(st).find((d) => isHandbackCard(d) && d.ref?.issue === b.issue && ["open", "answered"].includes(d.status));
  if (raced) return raced;
  const target = pr ? `PR #${pr}` : `Issue #${b.issue}`;
  const { decision } = requestDecision(st, {
    kind: "ask", key: handbackKey(b.issue, events[0].key), target: `issue-${b.issue}`, ref: { issue: b.issue, pr }, maintainerOnly: true,
    question: `${target} was handed back and has no implementer agent from APM. These events wait:\n${list}\nWho takes them?`,
    questionMsg: { key: "kit.decision.handback.question", vars: { target, events: list } },
    options: [
      {
        id: "new", label: "Start a new agent", labelMsg: { key: "kit.decision.handback.new.label" },
        effect: `a new implementer agent takes the waiting events of #${b.issue} on its next turn`,
        effectMsg: { key: "kit.decision.handback.new.effect", vars: { issue: b.issue } },
      },
      {
        id: "manual", label: "I do it myself", labelMsg: { key: "kit.decision.handback.manual.label" },
        effect: `adds Manual to #${b.issue} and drops the waiting events; no agent starts`,
        effectMsg: { key: "kit.decision.handback.manual.effect", vars: { issue: b.issue } },
      },
      {
        id: MINE, label: "Use my session", labelMsg: { key: "kit.decision.handback.mine.label" }, needsNote: true,
        effect: `the agent whose ID is in your note becomes the implementer of #${b.issue} and takes the waiting events; the engine refuses an agent it cannot check and asks again`,
        effectMsg: { key: "kit.decision.handback.mine.effect", vars: { issue: b.issue } },
      },
      ...suggestions.map((s) => ({
        id: s.option,
        label: `Use agent ${s.agentId}${s.title ? ` (${s.title})` : ""}`,
        labelMsg: s.title
          ? { key: "kit.decision.handback.suggestTitled.label", vars: { agentId: s.agentId, title: s.title } }
          : { key: "kit.decision.handback.suggest.label", vars: { agentId: s.agentId } },
        effect: `agent ${s.agentId}, working in the worktree of #${b.issue}, becomes the implementer and takes the waiting events`,
        effectMsg: { key: "kit.decision.handback.suggest.effect", vars: { agentId: s.agentId, issue: b.issue } },
      })),
    ],
    context: { role: HANDBACK_ROLE, issue: b.issue, pr, events: events.map((e) => e.key), suggestions },
  }, now);
  return decision;
}

// dispatchTurns: whether the waiting events of binding b are held for the maintainer. Opens the card (a dry run only says
// so in out.refused). Not for a PR or issue that is Manual (admit refuses those itself), nor without an open PR, except
// for the event `work handback --no-agent` posts for a Working issue with no PR.
export async function handbackHold(engine, snap, out, b, prObj, plan, now) {
  const noPr = handbackWaits(b) && plan.events.some((e) => String(e.key).startsWith(HANDBACK_EVENT));
  if (!noPr && !needsHandbackConsent(b, listRuns(engineState(engine)))) return false;
  // No snapshot: fail closed for a PR-bound binding (no card, no agent); the card opens once the snapshot shows the open PR.
  if (!snap) return Boolean(b.pr) || noPr;
  if ((!prObj && !noPr) || hasManualLabel(prObj) || hasManualLabel(snap.issues.find((i) => i.number === b.issue))) return false;
  if (engine.dryRun) out.refused.push({ job: { role: "implementer", issue: b.issue, pr: prObj?.number ?? null, phase: plan.kind }, reasons: ["handback: no implementer agent from APM; a new one needs the maintainer"] });
  else await holdForHandback(engine, b, prObj, plan.events, now);
  return true;
}

// fill: posts a queued implementer job as an inbox event. A maintainer's own `apm-flow start implementer` is consent to a
// new agent (an agent's start is not).
export function postQueuedEvent(engine, job, now) {
  postEvent(engine.state, job.issue, eventFromJob(job), now);
  if (engine.dryRun || job.role !== "implementer" || !String(job.cause ?? "").startsWith("start") || sourceOf(job) !== "maintainer") return;
  approveReplacement(engine.state, job.issue, "maintainer", now);
  // The consent answers the open card now, so the same tick sends the turn.
  dismissDecisions(engineState(engine), (d) => isHandbackCard(d) && d.ref?.issue === job.issue, "a maintainer started an agent", now);
}

// Dismisses the open cards whose situation is gone: its events no longer wait, the issue or PR is Manual, or either closed.
export function dismissHandbackCards(engine, snap, now = engine.now()) {
  if (!snap) return [];
  const runs = listRuns(engineState(engine));
  return dismissDecisions(engineState(engine), (d) => {
    if (!isHandbackCard(d)) return false;
    const issue = snap.issues.find((i) => i.number === d.ref?.issue);
    if (!issue || hasManualLabel(issue)) return true;
    const pr = d.ref?.pr ? snap.prs.find((p) => p.number === d.ref.pr) : null;
    if (d.ref?.pr && (!pr || hasManualLabel(pr))) return true;
    const b = readBinding(engine.state, d.ref.issue);
    if (!needsHandbackConsent(b, runs) && !handbackWaits(b)) return true; // consent stands (a start, a retry, a bound agent)
    const waiting = new Set((b ? planTurn(b, pr?.headRefOid ?? null).events : []).map((e) => e.key));
    return !(d.context?.events ?? []).some((k) => waiting.has(k));
  }, "the handed-back events no longer wait, consent stands, or the work is Manual or closed", now);
}

// Carries out an answered card, each step recorded so a retry repeats none: comment, then (manual) the label and the drop,
// or (new) the approval. A comment posted before a crash is found again, never posted twice.
export async function applyHandbackAnswer(engine, gh, d, o, now) {
  const st = engineState(engine);
  const issue = d.context.issue;
  const done = new Set(d.answer.steps ?? []);
  const by = d.answer.by || "the maintainer";
  // Their own session: check the agent first. A refusal binds nothing and opens the card again with the reason.
  const ownAgent = o.id === MINE ? String(d.answer.note ?? "").trim().split(/\s+/)[0] : d.context.suggestions?.find((s) => s.option === o.id)?.agentId ?? null;
  const external = o.id === MINE || o.id.startsWith("agent-");
  let checked = null;
  const note = d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : "";
  const text = `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label} — ${o.effect}.${note}\n`;
  // The privacy check runs before the bind: a refusal (PRIVATE_CONTENT) then leaves nothing bound, and the reopened card stays.
  if (!done.has("comment")) assertPublicText(text);
  if (external && !done.has("bind")) {
    checked = await checkExternal(engine, ownAgent, issue);
    if (checked.reason) {
      reopenDecision(st, d.id, checked.reason, now);
      return;
    }
    // Bound before the comment: a refusal on a retry never leaves a comment that says the agent became the implementer.
    const { view } = checked;
    bindAgent(engine.state, issue, {
      agent: { kind: backendOf(engine).kind, agentId: view.handle.agentId, sessionKey: view.sessionKey ?? null, ...(view.handle.workspaceId ? { workspaceId: view.handle.workspaceId } : {}), external: true, launch: null },
      provider: view.provider, model: view.model ?? null, thinking: null, worktree: view.handle.cwd, pr: d.context.pr ?? null,
    }, "external", now);
    markStep(st, d.id, "bind", now);
  }
  if (!done.has("comment")) {
    if (!gh.issueItems(issue).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""))) gh.comment(issue, text);
    markStep(st, d.id, "comment", now);
  }
  const steps = new Set(readDecision(st, d.id)?.answer?.steps ?? []);
  if (o.id === "manual") {
    if (!steps.has("label")) {
      gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${issue}/labels`, "-f", "labels[]=Manual");
      markStep(st, d.id, "label", now);
    }
    if (!steps.has("drop")) {
      const keys = (readBinding(engine.state, issue)?.inbox ?? []).map((e) => e.key);
      dropStale(engine.state, issue, keys, now);
      markStep(st, d.id, "drop", now);
    }
  } else if (o.id === "new" && !steps.has("approve")) {
    approveReplacement(engine.state, issue, by, now);
    markStep(st, d.id, "approve", now);
  }
  markApplied(st, d.id, o.id, now);
}
