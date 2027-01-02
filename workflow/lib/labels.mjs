// Label sync and check. Rules: workflow/spec/labels.md.
import { KIT_GROUPS } from "./config.mjs";
import { canonicalState, isLegacyState } from "../../shared/state-alias.mjs";
import { isBlockerNote, MANUAL_LABEL, phaseOf, typeProblem } from "./protocol.mjs";

const norm = (s) => (s || "").toLowerCase();

// live: [{name,color,description}] on GitHub; catalog: config.labels; usage: Map name(lowercase) -> issue count (for prune).
// Returns ordered steps: {op:"rename"|"create"|"update"|"delete", ...} and warnings for unknown labels kept.
export function planSync(live, catalog, { prune = false, usage = new Map() } = {}) {
  const steps = [];
  const byName = new Map(live.map((l) => [norm(l.name), l]));
  const claimed = new Set();
  for (const want of catalog) {
    let have = byName.get(norm(want.name));
    if (!have) {
      const alias = (want.aliases || []).map((a) => byName.get(norm(a))).find((l) => l && !claimed.has(norm(l.name)));
      if (alias) {
        steps.push({ op: "rename", from: alias.name, name: want.name, color: want.color, description: want.description || "" });
        claimed.add(norm(alias.name));
        claimed.add(norm(want.name));
        continue;
      }
      steps.push({ op: "create", name: want.name, color: want.color, description: want.description || "" });
      continue;
    }
    claimed.add(norm(have.name));
    if (have.name !== want.name || norm(have.color) !== norm(want.color) || (have.description || "") !== (want.description || "")) {
      steps.push({ op: "update", from: have.name, name: want.name, color: want.color, description: want.description || "" });
    }
  }
  const warnings = [];
  // An unlisted label with a key the kit's groups use would look like one of them to people; say so.
  const kitKeys = new Set(catalog.filter((l) => KIT_GROUPS.includes(l.group) && l.name.includes(":")).map((l) => norm(l.name.split(":")[0])));
  for (const l of live.filter((l) => !claimed.has(norm(l.name)))) {
    if (l.name.includes(":") && kitKeys.has(norm(l.name.split(":")[0]))) warnings.push(`label "${l.name}" uses a key of the kit's groups but is not listed; add it to that group or rename it`);
    const used = usage.get(norm(l.name)) || 0;
    if (prune && !used) steps.push({ op: "delete", name: l.name });
    else warnings.push(`label "${l.name}" is not in the list${used ? ` (on ${used} issue(s), kept)` : " (run sync --prune to delete)"}`);
  }
  return { steps, warnings };
}

export const describeStep = (s) =>
  ({ create: `create ${s.name}`, update: `update ${s.from === s.name ? s.name : `${s.from} -> ${s.name}`}`, rename: `rename ${s.from} -> ${s.name}`, delete: `delete ${s.name}` })[s.op];

// issues: [{number, state:"open"|"closed", labels:[name], type, pr?:bool, issue?:number|null, comments?:[{body}]}]
// comments are needed only for open Blocked issues; issue is the linked issue number for open Blocked PRs.
// Returns problem strings; empty means compliant.
export function checkIssues(issues, config) {
  const groups = new Map(config.labels.map((l) => [l.name, l.group]));
  const types = config.issueTypes || [];
  const byNumber = new Map(issues.filter((i) => !i.pr).map((i) => [i.number, i]));
  const problems = [];
  for (const i of issues) {
    const ref = `${i.pr ? "PR" : "issue"} #${i.number}`;
    const count = (g) => i.labels.filter((l) => groups.get(l) === g);
    const states = count("state");
    // Labels not in the list are the repository's own: never interpreted, never a problem.
    // Manual may accompany another mode label (e.g. Design + Manual) so a maintainer can take over any work.
    for (const g of ["priority", "size", "mode"]) {
      const hits = g === "mode" ? count(g).filter((l) => l !== MANUAL_LABEL) : count(g);
      if (hits.length > 1) problems.push(`${ref}: more than one ${g}: ${hits.join(", ")}`);
    }
    const verdicts = count("verdict");
    if (i.pr) {
      if (i.state === "open" && states.length > 1) problems.push(`${ref}: more than one state: ${states.join(", ")}`);
      if (i.state === "open" && verdicts.length > 1) problems.push(`${ref}: more than one verdict: ${verdicts.join(", ")} (run apm-flow verdict ${i.number})`);
      if (i.state === "open" && states.includes("Blocked") && i.issue != null) {
        const issue = byNumber.get(i.issue);
        if (issue && (issue.state !== "open" || !issue.labels.includes("Blocked"))) {
          const current = issue.state === "closed" ? "closed" : issue.labels.filter((l) => groups.get(l) === "state").join(", ") || "no state";
          problems.push(`${ref}: Blocked while issue #${i.issue} is ${current} (run apm-flow pr-label ${i.number} <state>)`);
        }
      }
      continue;
    }
    if (verdicts.length) problems.push(`${ref}: a verdict label is for PRs only: ${verdicts.join(", ")}`);
    if (i.state === "open" && states.length !== 1) problems.push(`${ref}: needs exactly one state label, has ${states.length ? states.join(", ") : "none"}`);
    if (i.state === "closed" && states.length) problems.push(`${ref}: closed but still has state ${states.join(", ")}`);
    if (types.length) {
      const problem = typeProblem({ type: i.type }, types);
      if (problem?.reason === "missing") problems.push(`${ref}: issue type missing`);
      else if (problem?.reason === "unsupported") problems.push(`${ref}: issue type "${problem.type}" is not one of ${types.join(", ")}`);
      else if (problem?.reason === "unavailable") problems.push(`${ref}: issue type unavailable (GitHub did not return the type)`);
    }
    if (i.state === "open" && states.includes("Blocked") && !(i.comments || []).some((c) => isBlockerNote(c.body) || phaseOf(c.body) === "needs-user")) {
      problems.push(`${ref}: Blocked without a blocker comment (<!-- apm:blocked --> or <!-- apm:needs-user -->)`);
    }
  }
  return problems;
}

// Live labels that differ from the catalog (missing or changed): these fail a check, unknown extras only warn.
// A repository that still has an old state label (shared/state-alias.mjs) is named with the migration command; this also
// holds when both the old and the new label exist, where labels sync renames nothing.
export const labelDrift = (live, catalog) => {
  const { steps } = planSync(live, catalog);
  const out = steps.map((s) => `label out of sync: ${describeStep(s)} (${isLegacyState(s.from) ? "run apm-flow migrate, or apm-flow labels sync" : "run apm-flow labels sync"})`);
  const renamed = new Set(steps.filter((s) => s.op === "rename").map((s) => norm(s.from)));
  for (const l of live) {
    if (isLegacyState(l.name) && !renamed.has(norm(l.name))) out.push(`label out of sync: the state label ${l.name} is named ${canonicalState(l.name)} now (run apm-flow migrate: it moves the open items, then the old label can go)`);
  }
  return out;
};
