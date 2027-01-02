// Eva replayable sources: the one list of what replay can replay (workflow/spec/report.md, "Replay runs" and "Issue intake").
// Replay and intake both read it, so the two cannot drift. Pure: no file, clock or network. A later source adds one entry here.
import { COLLECTOR_ID as FAILURES_ID } from "../failures.mjs";

// { detector, input, classes? }. `input` is the input kind of the replay case. A source with `classes` replays only those
// classes. An entry with an empty `classes` list is known but replays nothing yet.
export const REPLAYABLE_SOURCES = Object.freeze([
  Object.freeze({ detector: "doc-links", input: "eva.sample" }),
  Object.freeze({ detector: "eslint-suppressions", input: "eva.sample" }),
  Object.freeze({ detector: "coverage-gaps", input: "eva.sample" }),
  Object.freeze({ detector: FAILURES_ID, input: "eva.failure", classes: Object.freeze(["ci-unresolved"]) }),
]);

const active = (s) => s.classes === undefined || s.classes.length > 0;

// The detector ids that replay can replay, in list order.
export const REPLAYABLE_DETECTORS = Object.freeze(REPLAYABLE_SOURCES.filter(active).map((s) => s.detector));

// Returns null when replay can replay the item, else the reason: "detector-not-replayable" or "input-not-replayable".
// A missing `input` or `class` skips that check (intake knows the class, not the input kind).
export function replayable({ detector, input, class: cls } = {}) {
  const s = REPLAYABLE_SOURCES.find((x) => x.detector === detector);
  if (!s || !active(s)) return "detector-not-replayable";
  if (input !== undefined && input !== s.input) return "input-not-replayable";
  if (s.classes !== undefined && cls !== undefined && !s.classes.includes(cls)) return "input-not-replayable";
  return null;
}
