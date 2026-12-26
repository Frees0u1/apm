// A bound session that still runs in the backend after its run ended (workflow/spec/engine.md, Admission gate 3).
// The memory backend and the fake clock only: no network, no real ports.
import assert from "node:assert/strict";
import test from "node:test";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

const started = async (engine) => (await tick(engine)).started.filter((s) => s.job.role === "implementer");

test("a turn queued for an orphan-live session claims it at once although every implementer slot is busy, and never twice", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"])] });
  const capacity = (implementer) => { engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, capacity: { implementer } } }; };
  capacity(2);
  const both = await started(engine);
  const first = both.find((s) => s.job.issue === 12);
  assert.ok(first && both.length === 2, "issues 12 and 13 start");
  // The run of issue 12 ends in the registry while its agent still runs: the session is an orphan.
  runs.transition(dir, first.run, "cancelled", { note: "report collected early" }, engine.now());
  capacity(3);
  assert.equal((await started(engine)).length, 1, "issue 14 starts beside the orphan and issue 13");
  capacity(2); // the runs of issues 13 and 14 fill both slots
  const bound = () => implementers.readBinding(filesState(dir), first.job.issue);
  implementers.editBinding(filesState(dir), first.job.issue, (b) => Object.assign(b, { turn: null }), engine.now());
  implementers.postEvent(filesState(dir), first.job.issue, { key: "retry:1", kind: "revise", source: "maintainer", text: "Continue." }, engine.now());
  const claimed = await started(engine);
  assert.equal(claimed.filter((s) => s.job.issue === first.job.issue).length, 1, "one run on the bound agent");
  const again = await started(engine);
  assert.equal(again.filter((s) => s.job.issue === first.job.issue).length, 0, "no second run for the binding");
  assert.equal(bound().orphanLive, undefined, "the live run covers the session");
});
