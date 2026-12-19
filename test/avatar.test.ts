import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { runAvatarState, type RunRow } from "../shared/panel.ts";

const run = (state: string, routed = false) => ({ state, routed }) as unknown as RunRow;

test("a run's avatar ring follows its state", () => {
  assert.equal(runAvatarState(run("running")), "running");
  for (const s of ["lost", "no_report", "failed"]) assert.equal(runAvatarState(run(s)), "attention", s);
  assert.equal(runAvatarState(run("waiting")), "attention");
  for (const s of ["lost", "no_report", "failed"]) assert.equal(runAvatarState(run(s, true)), "idle", `${s} routed`);
  for (const s of ["queued", "starting", "suspended", "ended", "reported", "published", "done", "cancelled"]) assert.equal(runAvatarState(run(s)), "idle", s);
});

test("only the shared avatar module draws the ring; RunAvatar draws no border of its own", () => {
  const dir = new URL("../client/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".tsx") && n !== "Agents.tsx")) {
    assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /<RunningRing|<AttentionRing/, `${f} uses a ring directly`);
  }
  const apm = readFileSync(new URL("run-ui.tsx", dir), "utf8");
  const start = apm.indexOf("function RunAvatar");
  const body = apm.slice(start, apm.indexOf("\n}\n", start));
  assert.ok(start > 0 && body.includes("<ProviderAvatar"), "RunAvatar renders the shared avatar");
  assert.doesNotMatch(body, /border/, "RunAvatar has no border");
});
