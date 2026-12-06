// The engine's permission hook (03 section 3.6, spec: workflow/spec/permissions.md). Every tick's reconcile calls
// brokerRequests() for each live run with the pending requests its agent lists (`agent.permission.before` only nudges
// the board's engine host to tick early; hook events are hints, spike S1). onPermission() decides each new request; an
// approve or deny is answered on the backend (respondToPermission). A pending request is left for the maintainer: the
// run is marked `waiting` and a `permission` signal is queued, so the board and the overseer see it; once the
// maintainer answers in Paseo the agent lists no request and reconcile moves the run back to `running`. The maintainer's "Always allow" calls
// alwaysAllow(), which writes a grant into permissions.yml (applied under every profile).
import { decide, normalize, patternFor } from "../broker.mjs";
import { rolePolicy } from "../policy.mjs";
import { listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { enqueue } from "./signals.mjs";
import { appendEvent } from "./store.mjs";

// The run a request belongs to: by run id, else by the agent id of its backend handle.
export function runFor(dir, { run = null, agentId = null } = {}) {
  if (run) return readRun(dir, run);
  if (agentId) return listRuns(dir).find((r) => r.backend?.agentId === agentId) ?? null;
  return null;
}

const label = (r) => `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : r.ref?.issue ? `#${r.ref.issue}` : r.role} ${r.role}`;

// engine: { dir, config, store?, now() }; target: { run } or { agentId }; request: the Paseo AgentPermissionRequest;
// ctx: { worktree, repo } of the run (the broker needs them to tell a worktree edit from a primary-checkout edit, and
// which paths a read may name; the state directory, engine.dir, is readable too).
// Returns the broker's decision ({ decision, rule, response, ... }); an unknown run is pending ("not an APM run").
export function onPermission(engine, target, request, ctx = {}) {
  const now = engine.now ? engine.now() : Date.now();
  const r = runFor(engine.dir, target);
  if (!r) return { decision: "pending", rule: "no-run", subject: normalize(request).subject, response: null };
  const policy = rolePolicy(engine.config, r.role);
  const grants = engine.store ? engine.store.grants() : [];
  const d = decide({ run: { role: r.role, provider: r.provider }, policy, grants, request, ctx: { commands: engine.config?.commands, state: engine.dir, ...ctx } });
  appendEvent(engine.dir, { kind: "permission", run: r.run, request: request.id ?? null, decision: d.decision, rule: d.rule, subject: d.subject }, now);
  if (d.decision === "pending") {
    if (r.state === "running") transition(engine.dir, r.run, "waiting", { note: `permission: ${d.subject}` }, now);
    enqueue(engine.dir, { key: `permission:${r.run}:${String(request.id ?? "request").replace(/[^\w#@.:+-]/g, "_")}`.slice(0, 200), kind: "permission", text: `${label(r)} asks to run \`${d.subject}\` (${d.rule}); approve once or always`, ref: r.ref }, now);
  }
  return d;
}

// "Always allow": a grant for the run's role and the request's pattern (`npm view *`), recorded with who and why.
export function alwaysAllow(engine, target, request, { by, reason = null, pattern = null } = {}) {
  const r = runFor(engine.dir, target);
  if (!r) throw new Error("not an APM run");
  if (!engine.store) throw new Error("no config store to write the grant to");
  return engine.store.addGrant({ role: r.role, pattern: pattern || patternFor(request), by, reason: reason || `always allowed from run ${r.run}` });
}

// The requests an agent lists for run `r` (backend list()/status() shape: `requests`, Paseo AgentPermissionRequest
// objects), each decided once: approve and deny are answered on the backend, pending stays for the maintainer. The
// decisions are kept on the run (`permissions`: request id -> decision) so a request is never decided twice. Returns how
// many of the agent's requests are still pending (the run is `waiting` while any is).
export async function brokerRequests(engine, r, agent, backend) {
  const requests = Array.isArray(agent?.requests) ? agent.requests.filter((q) => q?.id) : [];
  if (!requests.length) return agent?.pendingPermissions ?? 0;
  const seen = { ...(r.permissions || {}) };
  let left = 0;
  for (const q of requests) {
    if (seen[q.id] === "pending") {
      left++;
      continue;
    }
    if (seen[q.id]) continue; // answered on an earlier tick; the agent has not dropped it yet
    const d = onPermission(engine, { run: r.run }, q, { worktree: r.cwd ?? null, repo: engine.config?.root ?? null });
    if (d.response) {
      try {
        await backend.respondToPermission(r.backend, q.id, d.response);
        seen[q.id] = d.decision;
      } catch {
        left++; // tried again next tick
      }
    } else {
      seen[q.id] = "pending";
      left++;
    }
  }
  updateRun(engine.dir, r.run, { permissions: seen }, engine.now());
  return left;
}
