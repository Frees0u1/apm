// The child filer, shared by the engine's publisher (a planner's split) and `apm-flow request file` (an epic draft).
// It files children under a parent in order and keeps the parent's tracker checklist, so a run that stops halfway
// resumes without filing twice. `g` has the github.mjs shape: json(...args) and gh(...args).
import { ignore } from "../../shared/ignore.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { sizeLabel, sizesOf } from "./plan.mjs";

const CHILD_LINE = /^\s*[-*] \[[ xX]\] #(\d+)\b.*<!-- apm:child (\S+) -->/gm;
// The children already filed for a parent, from its tracker checklist: { key: number }.
export const filedChildren = (body) => Object.fromEntries([...String(body || "").matchAll(CHILD_LINE)].map((m) => [m[2], Number(m[1])]));

// Files a split's children in order (each depends only on earlier ones) and keeps the parent's tracker checklist,
// `- [ ] #<n> <title> <!-- apm:child <key> -->`, up to date after each, so a publish that stops halfway resumes
// without filing twice. Returns [{ key, issue, state }] for the children filed now; `reused: true` marks a child
// that `existing` named (an earlier run created it), whose relations may already exist.
// Options, all off by default:
//   trailer      a line that stays the last line of the parent body: the checklist goes above it;
//   existing     (key) => number of an issue already filed for the key (a create that a crash left out of the
//                checklist): it is reused, not created again, and still gets its relations and the checklist line;
//   itemTrailer  (key) => a line that ends the body of the child filed for the key.
export function fileChildren(g, config, parent, number, children, state, { trailer = "", existing = null, itemTrailer = null } = {}) {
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
      const text = [c.body.trim(), `Part of #${number}.`, ...deps.map((n) => `Depends on #${n}`), itemTrailer?.(c.key)].filter(Boolean).join("\n\n");
      const labels = [state, sizeLabel(c.size, sizes), c.mode, ...inherited].filter(Boolean);
      made = g.json("api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", `title=${c.title}`, "-f", `body=${text}`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`]));
      if (!made?.number) throw new Error(`filing child ${c.key} of #${number} returned no issue`);
      if (made.id) ids.set(made.number, made.id);
    }
    nums[c.key] = made.number;
    // The native relations (the board, GitHub's own views and admission read them first): a sub-issue of the parent,
    // blocked by each dependency. Best effort: the body's lines above still carry both.
    const relations = [];
    try {
      g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${number}/sub_issues`, "-F", `sub_issue_id=${idOf(made.number)}`);
    } catch (e) {
      relations.push(`sub-issue: ${firstLine(e?.stderr || e?.message || e)}`);
    }
    for (const d of deps) {
      try {
        g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${made.number}/dependencies/blocked_by`, "-F", `issue_id=${idOf(d)}`);
      } catch (e) {
        relations.push(`blocked by #${d}: ${firstLine(e?.stderr || e?.message || e)}`);
      }
    }
    if (c.type) {
      try {
        g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${made.number}`, "-f", `type=${c.type}`);
      } catch (e) {
        ignore("a repository without issue types", e);
      }
    }
    if (!/^#{1,6} Children\s*$/m.test(body)) body += "\n\n## Children\n";
    body += `\n- [ ] #${made.number} ${c.title} <!-- apm:child ${c.key} -->`;
    g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${number}`, "-f", `body=${trailer ? `${body}\n\n${trailer}` : body}`);
    out.push({ key: c.key, issue: made.number, state, ...(prior ? { reused: true } : {}), ...(relations.length ? { relationErrors: relations } : {}) });
  }
  return out;
}
