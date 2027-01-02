import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { INTAKE_DETECTORS } from "../scripts/eva/experiments/intake.mjs";
import { REPLAYABLE_DETECTORS, REPLAYABLE_SOURCES, replayable } from "../scripts/eva/experiments/sources.mjs";

test("AC-1 (#2940): intake reads the one list, and the values stay doc-links, eslint-suppressions", () => {
  assert.deepEqual([...INTAKE_DETECTORS], [...REPLAYABLE_DETECTORS]);
  assert.deepEqual([...REPLAYABLE_DETECTORS], ["doc-links", "eslint-suppressions"]);
  for (const f of ["replay.mjs", "intake.mjs"]) {
    const src = fs.readFileSync(new URL(`../scripts/eva/experiments/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /\[\s*"doc-links"/, f);
  }
});

test("replayable: detector, input and class decide, with the fixed reason strings", () => {
  assert.equal(replayable({ detector: "doc-links", input: "eva.sample" }), null);
  assert.equal(replayable({ detector: "doc-links" }), null);
  assert.equal(replayable({ detector: "doc-links", input: "eva.failure" }), "input-not-replayable");
  assert.equal(replayable({ detector: "coverage-gaps", input: "eva.sample" }), "detector-not-replayable");
  // The failures source is listed with no class, so nothing of it replays yet.
  const f = REPLAYABLE_SOURCES.find((s) => s.classes);
  assert.deepEqual([...f.classes], []);
  assert.equal(replayable({ detector: f.detector, input: f.input, class: "regression" }), "detector-not-replayable");
  assert.ok(Object.isFrozen(REPLAYABLE_SOURCES));
});
