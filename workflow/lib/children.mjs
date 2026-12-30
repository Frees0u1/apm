// The child filer, shared by the engine's publisher (a planner's split) and `apm-flow request file` (an epic draft).
// It files children under a parent in order and keeps the parent's tracker checklist, so a run that stops halfway
// resumes without filing twice. `g` has the github.mjs shape: json(...args) and gh(...args).
import { ignore } from "../../shared/ignore.mjs";
import { findDuplicateOpenIssues } from "../../shared/intake.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { sizeLabel, sizesOf } from "./plan.mjs";

import { filedChildren } from "./child-marks.mjs";

export { filedChildren };

function nativeParent(issue) {
  return issue.parent?.number ?? issue.parent ?? Number(issue.parent_issue_url?.split("/").at(-1));
}

function parentsOf(issue) {
  const numbers = new Set([nativeParent(issue)]);
  for (const match of String(issue.body ?? "").matchAll(/^[ \t]*Part of #(\d+)\.?[ \t]*$/gm)) {
    numbers.add(Number(match[1]));
  }
  return numbers;
}

function childScope(issues, parent, number) {
  const open = issues.filter((i) => !i.pull_request && ![i.state, i.githubState].some((s) => String(s).toLowerCase() === "closed"));
  const direct = new Set(Object.values(filedChildren(parent.body)));
  const related = new Set();
  const itemNumbers = new Set();
  const ancestors = new Set([number]);
  const parents = parentsOf(parent);
  const links = new Map(open.map((i) => [i.number, parentsOf(i)]));
  for (const epic of open) {
    if (!labelNames(epic).includes("Epic")) continue;
    const items = Object.values(filedChildren(epic.body));
    if (epic.number !== number && !items.includes(number) && !parents.has(epic.number)) continue;
    ancestors.add(epic.number);
    for (const item of open) {
      if (!items.includes(item.number) && !links.get(item.number).has(epic.number)) continue;
      itemNumbers.add(item.number);
      for (const child of Object.values(filedChildren(item.body))) related.add(child);
    }
  }
  for (const issue of open) {
    const refs = links.get(issue.number);
    if (itemNumbers.has(issue.number) || [...refs].some((n) => itemNumbers.has(n))) related.add(issue.number);
    if (refs.has(number)) direct.add(issue.number);
    if (parents.has(issue.number)) ancestors.add(issue.number);
  }
  return open.filter((i) => !ancestors.has(i.number) && !labelNames(i).includes("Epic") && (direct.has(i.number) || related.has(i.number)))
    .sort((a, b) => Number(direct.has(b.number)) - Number(direct.has(a.number)) || a.number - b.number);
}

// Files a split's children in order (each depends only on earlier ones) and keeps the parent's tracker checklist,
// `- [ ] #<n> <title> <!-- apm:child <key> -->`, up to date after each, so a publish that stops halfway resumes
// without filing twice. Returns [{ key, issue, state }] for the children filed now; `reused: true` marks a child
// that `existing` named (an earlier run created it), whose relations may already exist.
// Options, all off by default:
//   trailer      a line that stays the last line of the parent body: the checklist goes above it;
//   existing     (key) => number of an issue already filed for the key (a create that a crash left out of the
//                checklist): it is reused, not created again, and still gets its relations and the checklist line;
//   itemTrailer  (key) => a line that ends the body of the child filed for the key.
export function fileChildren(g, config, parent, number, children, state, { trailer = "", existing = null, itemTrailer = null, openIssues = null } = {}) {
  let scope;
  const sizes = sizesOf(config);
  const inherited = labelNames(parent).filter((l) => /^(?:Priority|Area):/.test(l));
  const nums = filedChildren(parent.body);
  let body = String(parent.body || "").replace(/\s+$/, "");
  if (trailer && body.endsWith(trailer)) body = body.slice(0, -trailer.length).replace(/\s+$/, "");
  const out = [];
  // GitHub's REST relations take an issue's id, not its number.
  const ids = new Map();
  const idOf = (n) => {
    if (!ids.has(n)) ids.set(n, g.json("api", `repos/{owner}/{repo}/issues/${n}`)?.id ?? null);
    return ids.get(n);
  };
  for (const c of children || []) {
    if (nums[c.key]) continue;
    const deps = c.dependsOn.map((d) => (typeof d === "number" ? d : nums[d])).filter(Boolean);
    const prior = existing?.(c.key);
    let made = prior ? { number: prior } : null;
    if (!made) {
      scope ??= childScope(openIssues ?? g.openIssues(), parent, number);
      made = findDuplicateOpenIssues(c.title, scope)[0];
    }
    const reused = Boolean(made);
    if (reused && made.id) ids.set(made.number, made.id);
    if (!made) {
      const text = [c.body.trim(), `Part of #${number}.`, ...deps.map((n) => `Depends on #${n}`), itemTrailer?.(c.key)].filter(Boolean).join("\n\n");
      const labels = [state, sizeLabel(c.size, sizes), c.mode, ...inherited].filter(Boolean);
      made = g.json("api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", `title=${c.title}`, "-f", `body=${text}`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`]));
      if (!made?.number) throw new Error(`filing child ${c.key} of #${number} returned no issue`);
      if (made.id) ids.set(made.number, made.id);
      scope.unshift({ ...made, title: c.title, parent: number, blockedBy: deps });
    }
    nums[c.key] = made.number;
    // The native relations (the board, GitHub's own views and admission read them first): a sub-issue of the parent,
    // blocked by each dependency. Best effort: the body's lines above still carry both.
    const relations = [];
    const current = prior ? g.json("api", `repos/{owner}/{repo}/issues/${prior}`) : made;
    if (prior && current?.id) ids.set(prior, current.id);
    if (!nativeParent(current ?? {})) {
      try {
        g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${number}/sub_issues`, "-F", `sub_issue_id=${idOf(made.number)}`);
      } catch (e) {
        relations.push(`sub-issue: ${firstLine(e?.stderr || e?.message || e)}`);
      }
    }
    let blocked = made.blockedBy ?? [];
    if (reused && deps.length && !made.blockedBy) {
      const path = `repos/{owner}/{repo}/issues/${made.number}/dependencies/blocked_by?per_page=100`;
      blocked = g.json("api", path, "--paginate", "--slurp").flat().map((i) => i.number);
    }
    for (const d of new Set(deps)) {
      if (d === made.number || blocked.includes(d)) continue;
      try {
        g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${made.number}/dependencies/blocked_by`, "-F", `issue_id=${idOf(d)}`);
      } catch (e) {
        relations.push(`blocked by #${d}: ${firstLine(e?.stderr || e?.message || e)}`);
      }
    }
    if (c.type && (!reused || prior)) {
      try {
        g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${made.number}`, "-f", `type=${c.type}`);
      } catch (e) {
        ignore("a repository without issue types", e);
      }
    }
    if (!/^#{1,6} Children\s*$/m.test(body)) body += "\n\n## Children\n";
    body += `\n- [ ] #${made.number} ${c.title} <!-- apm:child ${c.key} -->`;
    g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${number}`, "-f", `body=${trailer ? `${body}\n\n${trailer}` : body}`);
    out.push({ key: c.key, issue: made.number, state, ...(reused ? { reused: true } : {}), ...(relations.length ? { relationErrors: relations } : {}) });
  }
  return out;
}
