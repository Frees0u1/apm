// The order of the toolbar Refresh of the Stats view (client/stats-refresh.ts): bump, render, one invalidation, with the force flag on
// for all of it. The real render and the react-query refetch are not run here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { forcing, refetchForced, refreshWith } from "../client/stats-refresh.ts";

test("refresh: forces on, bumps the cutoff, waits for the render, invalidates once, then forces off", async () => {
  const log: string[] = [];
  assert.equal(forcing(), false);
  await refreshWith({
    bump: () => log.push(`bump force=${forcing()}`),
    tick: async () => { log.push(`tick force=${forcing()}`); },
    invalidate: async () => { log.push(`invalidate force=${forcing()}`); },
  });
  assert.deepEqual(log, ["bump force=true", "tick force=true", "invalidate force=true"], "the invalidation comes after the bump and the render, once");
  assert.equal(forcing(), false);
});

test("refresh: the force flag is off again when the invalidation fails", async () => {
  await assert.rejects(refreshWith({ bump() {}, tick: async () => {}, invalidate: async () => { throw new Error("read failed"); } }), /read failed/);
  assert.equal(forcing(), false);
});

test("pull: a refetch of one query runs with the force flag on", async () => {
  let seen = false;
  await refetchForced(async () => { seen = forcing(); });
  assert.equal(seen, true);
  assert.equal(forcing(), false);
});
