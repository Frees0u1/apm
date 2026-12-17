// `apm-flow say`: the maintainer's instruction, relayed to the implementer bound to an issue through the engine's own
// state (the binding's inbox). No GitHub comment is ever read as a relay: only a caller that is the supervisor, or the
// maintainer at their own terminal, can write the event, and the record comment it posts is never a signal.
import { stateOf } from "./state/index.mjs";
import { hasAgentMarkers } from "../identity.mjs";
import { STALE_MS } from "../supervisor-session.mjs";
import { isMaintainer } from "../protocol.mjs";
import { issueOfPr } from "./launcher.mjs";
import { postEvent, readBinding } from "./implementers.mjs";


export const RELAY_MARKER = "<!-- apm:relay -->";
const MAX_TEXT = 4000;

// Who may relay. env: the process environment (PASEO_AGENT_ID is set in every Paseo agent session, implementers and
// verifiers included); claim: supervisor-session.json as written; ghLogin: the local gh login (read only outside agent sessions).
// A Paseo session must be exactly the engine's supervisor agent, or the claim's session while the claim is fresh (the
// engine treats it as the supervisor only then). Any other agent session, with or without a Paseo id (Claude Code, Codex,
// APM_ROLE: hasAgentMarkers), is refused and never gets the maintainer's own gh login. Only a human terminal falls through
// to the gh login, which must be a configured maintainer. `--by`, $USER and any comment text carry no authority.
// -> { ok: true, by, origin } | { ok: false, reason }
export function authorizeRelay({ env = process.env, claim = null, ghLogin = null, maintainers = [], now = Date.now() }) {
  const session = env.PASEO_AGENT_ID || "";
  const refused = { ok: false, reason: "say is for the supervisor or the maintainer; this agent session is neither" };
  if (session) {
    const fresh = claim?.seen && now - Date.parse(claim.seen) < STALE_MS;
    const supervisors = [fresh ? claim.paseoAgentId : null, claim?.agent?.agentId].filter(Boolean);
    return supervisors.includes(session) ? { ok: true, by: `supervisor:${session.slice(0, 8)}`, origin: "supervisor" } : refused;
  }
  if (hasAgentMarkers(env)) return refused;
  if (isMaintainer(ghLogin, maintainers)) return { ok: true, by: `maintainer:${ghLogin}`, origin: "maintainer" };
  return { ok: false, reason: ghLogin ? `gh is signed in as ${ghLogin}, who is not a configured maintainer` : "no gh login to check: only the supervisor or a maintainer may use say" };
}

// Maps the target (an issue or a PR of this repository, from the snapshot) to its issue and PR. { issue, pr } or { error }.
export function resolveTarget(snapshot, n, branchPrefix = "agent/issue-") {
  if (!Number.isInteger(n) || n <= 0) return { error: "the target is an issue or PR number" };
  if (snapshot?.prs?.some((p) => p.number === n)) {
    const issue = issueOfPr(snapshot, n, branchPrefix);
    return issue ? { issue, pr: n } : { error: `PR #${n} is not an agent PR (its branch does not start with ${branchPrefix})` };
  }
  if (snapshot?.issues?.some((i) => i.number === n)) return { issue: n, pr: null };
  return { error: `#${n} is not an issue or PR of this repository (as of the engine's last snapshot)` };
}

// Posts the instruction into the bound implementer's inbox. The caller is authorized first (authorizeRelay).
// { issue, pr, text, by, origin, snapshot, branchPrefix, now } -> { ok: true, issue, pr, key, added } | { ok: false, reason }
export function relay(state, { target, text, by, origin, snapshot, branchPrefix, now = Date.now() }) {
  const body = String(text ?? "").trim();
  if (!body) return { ok: false, reason: "nothing to say: give the instruction as text" };
  if (body.length > MAX_TEXT) return { ok: false, reason: `the instruction is ${body.length} characters; the limit is ${MAX_TEXT}` };
  const t = resolveTarget(snapshot, target, branchPrefix);
  if (t.error) return { ok: false, reason: t.error };
  const binding = readBinding(state, t.issue);
  if (!binding) return { ok: false, reason: `issue #${t.issue} has no bound implementer; start one first (apm-flow start implementer ${t.issue})` };
  const pr = t.pr ?? binding.pr ?? null;
  const key = `relay:${t.issue}@${new Date(now).toISOString()}`;
  const { added } = postEvent(state, t.issue, { key, kind: pr ? "revise" : "implement", source: "maintainer", relayed: true, relayedBy: by, origin, text: body, pr }, now);
  return { ok: true, issue: t.issue, pr, key, added };
}

// The whole `apm-flow say`: authorize the caller, relay, then post the record comment (a failed comment only warns: the
// relay already stands in the engine's state). loginOf() reads the gh login, and only when no agent session is set.
// -> { ok, message }
export async function sayCommand(state, { config, target, text, label = null, claim, snapshot, loginOf, botGh, env = process.env, now = Date.now() }) {
  const auth = authorizeRelay({ env, claim, ghLogin: hasAgentMarkers(env) ? null : loginOf(), maintainers: config.maintainers, now });
  if (!auth.ok) return { ok: false, message: `say refused: ${auth.reason}` };
  const origin = label || auth.origin;
  const r = relay(state, { target, text, by: auth.by, origin, snapshot, branchPrefix: config.branchPrefix, now });
  if (!r.ok) return { ok: false, message: `say: ${r.reason}` };
  try {
    (await botGh(config)).comment(r.pr ?? r.issue, recordComment({ by: auth.by, origin, text }));
  } catch (e) {
    console.error(`warning: the record comment was not posted (${e.message}); the instruction stands`);
  }
  return { ok: true, message: r.added ? `relayed to the implementer of #${r.issue}; the engine sends it as the next turn` : `already relayed (${r.key})` };
}

// Relays of the last 24 h from the event log (newest first), for the APM panel.
export function recentRelays(dir, now = Date.now(), windowMs = 24 * 3600_000) {
  return stateOf(dir).events.read({ kind: "implementer.event", since: new Date(now - windowMs).toISOString() })
    .filter((e) => e.relayed && e.issue)
    .map((e) => ({ at: e.at, issue: e.issue, relayedBy: e.relayedBy ?? null, origin: e.origin ?? null, text: e.preview ?? "" }))
    .reverse();
}

// The record comment: for the trail only. Its marker line makes it an agent item, never a maintainer signal.
export const recordComment = ({ by, origin, text }) => `${RELAY_MARKER}\nThe maintainer's instruction was relayed to the implementer by ${by} (from ${origin}). The engine delivers it as the next turn; this comment is only the record.\n\n> ${String(text).trim().replace(/\n/g, "\n> ")}`;
