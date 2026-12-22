// `apm-flow report parse` and `report template`. bin/cli.mjs passes its own option helpers.
import fs from "node:fs";

// report parse and report template. Parsing only reads: the engine collects every worker's report, records it on the
// run and publishes it (workflow/spec/engine.md, "Delivery"). Returns the text to print and the exit code: 0 valid, 1 invalid.
const ok = (out) => ({ out, code: 0 });

// `envelope` is the module workflow/lib/report.mjs, which bin/cli.mjs loads.
export async function reportCommand(sub, { kit, envelope, option, flag, fail, readStdin = () => fs.readFileSync(0, "utf8") }) {
  const { ctx } = await kit();
  const pr = option("--pr");
  const issue = option("--issue");
  const target = pr || issue;
  if (target && !/^\d+$/.test(target)) fail("--pr and --issue take a number");
  if (sub === "template") {
    try {
      return ok(envelope.reportTemplate(option("--role"), option("--status"), { issue: issue ? Number(issue) : null, pr: pr ? Number(pr) : null, head: option("--head") ?? null }));
    } catch (e) {
      fail(`report template --role <role> --status <status> [--issue <n>] [--pr <n>] [--head <sha>]: ${e.message}`);
    }
  }
  const json = flag("--json");
  const role = option("--role") ?? null;
  const since = option("--since") ?? null;
  if (since != null && Number.isNaN(Date.parse(since))) fail("--since takes an ISO time such as 2026-01-31T12:00:00Z");
  const run = option("--run") ?? null;
  if (run != null && !envelope.RUN_ID.test(run)) fail("--run takes a run id: 1-64 letters, digits, . : _ -");
  let text;
  if (target) {
    const { config, gh } = ctx();
    let items = gh.issueItems(Number(target));
    // An issue's report may be on its agent PR.
    if (issue) {
      const prs = gh.json("pr", "list", "--head", `${config.branchPrefix}${issue}`, "--state", "all", "--json", "number") || [];
      for (const p of prs) items = items.concat(gh.issueItems(p.number));
    }
    text = envelope.selectReport(items, config, { role, since, run });
  } else text = readStdin();
  const { report: r, errors } = envelope.extractReport(text, { lenient: true });
  if (!r) {
    return { out: `invalid report · ${errors.join("; ")}`, code: 1 };
  }
  return ok(json ? JSON.stringify({ ...r, action: envelope.routeOf(r).action }) : envelope.formatLine(r));
}
