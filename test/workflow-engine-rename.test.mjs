// A turn that goes to a bound implementer session renames it once a PR exists: `#12/impl <task>` becomes
// `#12/PR55/impl <task>`. The rename is best effort: it never stops or repeats the turn.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { workspaceTitle } from "../workflow/lib/engine/backend.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { bare, issue, report, setup } from "./engine-tick-helper.mjs";

// The first turn ends with a design-review report that names PR 55; a revise turn then goes to the same session.
async function reviseTurn(t, { failRename = false, noRename = false, external = false } = {}) {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.launcher.build = ((build) => (...args) => {
    const job = args[0];
    return { ...build(...args), worktreeKey: "issue-12", workspaceTitle: workspaceTitle({ role: job.role, ref: { issue: job.issue, pr: job.pr } }, "Fix it") };
  })(engine.launcher.build);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const agentId = runs.readRun(dir, first).backend.agentId;
  assert.match(mem.agents.get(agentId).spec.title, /^#12\/impl /, "the first name has no PR part");
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  if (noRename) mem.rename = undefined;
  if (external) {
    // The maintainer's own session: bound as external, working in the issue's linked worktree.
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-rename-"));
    t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
    mem.agents.get(agentId).handle.cwd = wt;
    engine.git = () => `worktree /primary\nbranch refs/heads/main\n\nworktree ${wt}\nbranch refs/heads/${engine.config.branchPrefix}12\n`;
    implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, agent: { ...b.agent, external: true } }), engine.now());
  }
  mem.failRename = failRename;
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const resumed = (await tick(engine)).started[0];
  return { dir, mem, agentId, resumed };
}

test("a bound turn renames the agent and its workspace once the PR exists (AC-6)", async (t) => {
  const { mem, agentId, resumed } = await reviseTurn(t);
  assert.equal(resumed.state, "running");
  assert.equal(mem.agents.size, 1, "the turn goes to the bound session");
  const renames = mem.calls.filter((c) => c[0] === "rename");
  assert.equal(renames.length, 1);
  assert.match(renames[0][2], /^#12\/PR55\/impl /);
  assert.match(renames[0][3], /^#12\/PR55\/impl /);
  assert.equal(renames[0][1], agentId);
  assert.equal(mem.status(mem.agents.get(agentId).handle).title, renames[0][2]);
});

test("a failed rename does not stop the turn (AC-6)", async (t) => {
  const { mem, resumed } = await reviseTurn(t, { failRename: true });
  assert.equal(resumed.state, "running");
  assert.equal(mem.calls.filter((c) => c[0] === "rename").length, 1);
  assert.ok(mem.sent.some((s) => s.text?.includes("Continue in this issue's existing workspace")), "the turn was sent");
});

test("a bound external session keeps the maintainer's names", async (t) => {
  const { mem, resumed } = await reviseTurn(t, { external: true });
  assert.equal(resumed.state, "running");
  assert.ok(mem.sent.some((s) => s.text?.includes("Continue in this issue's existing workspace")), "the turn was sent to the external session");
  assert.equal(mem.calls.filter((c) => c[0] === "rename").length, 0);
});

test("a backend without rename still takes the turn (AC-6)", async (t) => {
  const { mem, resumed } = await reviseTurn(t, { noRename: true });
  assert.equal(resumed.state, "running");
  assert.ok(mem.sent.some((s) => s.text?.includes("Continue in this issue's existing workspace")));
});
