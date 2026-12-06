// Post-merge pipelines as a repository fact (docs/architecture-v2/05-delivery-plan.md 5.4): which pipelines a merged
// PR selects, and each step after the local profile's skip, env and overrides. Planning only; running them is the
// engine's (W4).
import path from "node:path";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
// Branch and label globs: "/" is an ordinary character there, so `release/*` matches `release/1.2`.
const globHit = (value, glob) => value === glob || path.matchesGlob(String(value).replace(/\//g, "∕"), String(glob).replace(/\//g, "∕"));
const pathHit = (file, glob) => path.matchesGlob(file, glob);

// Why a pipeline matches ({ok, reasons}): every condition it gives must hold.
//   ctx: { base, head, files: [paths], labels: [names], type }
export function matchPipeline(p, ctx) {
  const w = isObj(p.when) ? p.when : {};
  const reasons = [];
  const fail = (why) => ({ ok: false, reasons: [why] });
  if (w.base !== undefined) {
    if (!asList(w.base).some((g) => globHit(ctx.base ?? "", g))) return fail(`base ${ctx.base ?? "?"} is not ${asList(w.base).join(" or ")}`);
    reasons.push(`base ${ctx.base}`);
  }
  if (w.head !== undefined) {
    if (!asList(w.head).some((g) => globHit(ctx.head ?? "", g))) return fail(`head ${ctx.head ?? "?"} is not ${asList(w.head).join(" or ")}`);
    reasons.push(`head ${ctx.head}`);
  }
  if (w.paths !== undefined) {
    const files = ctx.files || [];
    const hits = files.filter((f) => asList(w.paths).some((g) => pathHit(f, g)));
    if (w.only === true) {
      if (!files.length || hits.length !== files.length) return fail(`not every changed file matches ${asList(w.paths).join(", ")}`);
      reasons.push(`all ${files.length} changed file(s) match`);
    } else {
      if (!hits.length) return fail(`no changed file matches ${asList(w.paths).join(", ")}`);
      reasons.push(`${hits.length} changed file(s) match`);
    }
  }
  if (w.labels !== undefined) {
    const hit = asList(w.labels).find((g) => (ctx.labels || []).some((l) => globHit(l, g)));
    if (!hit) return fail(`no label ${asList(w.labels).join(" or ")}`);
    reasons.push(`label ${hit}`);
  }
  if (w.type !== undefined) {
    if (!asList(w.type).includes(ctx.type)) return fail(`type ${ctx.type ?? "(none)"} is not ${asList(w.type).join(" or ")}`);
    reasons.push(`type ${ctx.type}`);
  }
  return { ok: true, reasons: reasons.length ? reasons : ["no conditions"] };
}

// The plan for a merged PR. postMerge: the effective config's postMerge (a brief path string, or the mapping with
// pipelines from the repository and skip/env/overrides from the local profile).
// Returns { pipelines: [{id, reasons, steps: [{id, run, cwd, machine, expect, action: run|skip, overridden}], onFailure,
// deployer}], skipped: [{id, reasons}], env }.
export function planPostMerge(postMerge, ctx) {
  const pm = isObj(postMerge) ? postMerge : { brief: typeof postMerge === "string" ? postMerge : "" };
  const pipelines = Array.isArray(pm.pipelines) ? pm.pipelines : [];
  const skip = new Set(asList(pm.skip));
  const overrides = isObj(pm.overrides) ? pm.overrides : {};
  const env = isObj(pm.env) ? pm.env : {};
  if (!pipelines.length) {
    // A repository without pipelines keeps today's behavior: the brief, followed by a deployer run.
    const brief = pm.brief || "";
    return { pipelines: brief ? [{ id: "brief", reasons: ["no pipelines; the brief is the deployer's"], steps: [], onFailure: "deployer", deployer: { brief, when: "always" } }] : [], skipped: [], env };
  }
  const out = [];
  const skipped = [];
  for (const p of pipelines) {
    const m = matchPipeline(p, ctx);
    if (!m.ok) {
      skipped.push({ id: p.id, reasons: m.reasons });
      continue;
    }
    const steps = (p.steps || []).map((s) => {
      const keyed = `${p.id}.${s.id}`;
      const step = { id: s.id, run: s.run, cwd: s.cwd || "worktree", machine: s.machine === true, ...(s.expect ? { expect: s.expect } : {}), ...(s.timeoutMinutes ? { timeoutMinutes: s.timeoutMinutes } : {}), action: "run" };
      if (!step.machine) return step;
      if (skip.has(keyed) || skip.has(s.id)) return { ...step, action: "skip" };
      const o = overrides[keyed] ?? overrides[s.id];
      return o ? { ...step, ...o, overridden: true } : step;
    });
    const brief = p.deployer?.brief || pm.brief || "";
    out.push({ id: p.id, reasons: m.reasons, steps, onFailure: p.onFailure || "deployer", deployer: { brief, when: p.deployer?.when || (brief ? "on-failure" : "never") } });
    if (p.exclusive === true) {
      for (const rest of pipelines.slice(pipelines.indexOf(p) + 1)) skipped.push({ id: rest.id, reasons: [`${p.id} is exclusive`] });
      // An exclusive pipeline runs alone: drop the ones matched before it.
      for (const earlier of out.slice(0, -1)) skipped.push({ id: earlier.id, reasons: [`${p.id} is exclusive`] });
      return { pipelines: [out.at(-1)], skipped, env };
    }
  }
  return { pipelines: out, skipped, env };
}

// Plain-text plan for the CLI.
export function formatPlan(plan, ctx) {
  const lines = [`post-merge plan for ${ctx.label || "the change"} (base ${ctx.base ?? "?"}, head ${ctx.head ?? "?"}, ${ctx.files?.length ?? 0} file(s))`];
  if (!plan.pipelines.length) lines.push("  no pipeline matches: nothing to run after the merge");
  for (const p of plan.pipelines) {
    lines.push(`pipeline ${p.id}  (${p.reasons.join("; ")})`);
    if (!p.steps.length) lines.push("  (no steps)");
    for (const s of p.steps) lines.push(`  ${s.action === "skip" ? "skip" : "run "} ${s.id.padEnd(12)} ${s.run}  [${s.cwd}${s.machine ? ", machine" : ""}${s.overridden ? ", overridden by profile" : ""}${s.expect ? `, expect ${s.expect}` : ""}]`);
    lines.push(`  on failure: ${p.onFailure}; deployer: ${p.deployer.when}${p.deployer.brief ? ` (${p.deployer.brief})` : ""}`);
  }
  for (const s of plan.skipped) lines.push(`not selected: ${s.id} (${s.reasons.join("; ")})`);
  if (Object.keys(plan.env).length) lines.push(`env: ${Object.entries(plan.env).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  return lines.join("\n");
}

// Fenced shell commands in a post-merge.md, proposed as one pipeline's steps (apm-flow migrate prints it).
export function proposePipeline(markdown, { base = "main" } = {}) {
  const steps = [];
  for (const [, lang, body] of String(markdown).matchAll(/```([\w-]*)\n([\s\S]*?)```/g)) {
    if (lang && !["sh", "bash", "shell", "zsh", "console"].includes(lang)) continue;
    for (const raw of body.split("\n")) {
      const line = raw.replace(/^\$\s+/, "").trim();
      if (!line || line.startsWith("#")) continue;
      const machine = /\bnpm (i|install) -g\b|\bpaseo plugin\b|\bbrew\b/.test(line);
      steps.push({ id: `step-${steps.length + 1}`, run: line, cwd: "primary", ...(machine ? { machine: true } : {}) });
    }
  }
  return steps.length ? { id: "default", when: { base }, steps, onFailure: "deployer" } : null;
}
