import assert from "node:assert/strict";
import test from "node:test";
import { summarize } from "../workflow/lib/status.mjs";

const H1 = "bdb9585d00000000000000000000000000000001";
const H2 = "10bd02ea00000000000000000000000000000002";
const H3 = "cf2f95af00000000000000000000000000000003";

test("summarize awaitingReview excludes approved red CI, queued ci-fix, and fresh-pass PR with active revise run", () => {
  const sum = summarize(
    {
      prs: [
        { number: 681, issue: 680, title: "Red CI approved", isDraft: false, working: false, headSha: H1, verdict: "pass", ci: "red", conflicting: false, approved: true, signal: null },
        { number: 687, issue: 686, title: "Queued ci-fix", isDraft: false, working: false, headSha: H2, verdict: null, ci: "red", conflicting: false, approved: false, signal: null },
        { number: 716, issue: 715, title: "Active revise", isDraft: false, working: false, headSha: H3, verdict: "pass", ci: "green", conflicting: false, approved: false, signal: null },
        { number: 720, issue: 719, title: "Ready PR", isDraft: false, working: false, headSha: H3, verdict: "pass", ci: "green", conflicting: false, approved: false, signal: null },
      ],
      blocked: [], ready: [], waiting: [], open: new Set(), unanswered: [],
    },
    {
      queue: {
        prs: [],
        holds: [
          { pr: 681, head: H1, stage: "waiting", why: "CI failed", needsYou: false },
          { pr: 716, head: H3, stage: "awaiting-approval", why: "awaiting approval", needsYou: false },
        ],
      },
      runs: [{ role: "implementer", state: "running", ref: { issue: 715, pr: 716 } }],
      queued: [{ role: "implementer", phase: "ci-fix", pr: 687, issue: 686 }],
    },
  );
  assert.deepEqual(sum.awaitingReview.map((x) => x.number), [720]);
});

test("summarize excludes open reviewer gate and needsYou holds while rework is active", () => {
  const sum = summarize(
    {
      prs: [
        { number: 730, issue: 729, title: "Open reviewer gate", isDraft: false, working: false, headSha: H3, verdict: "pass", ci: "green", conflicting: false, approved: false, signal: null },
        { number: 731, issue: 730, title: "Active rework with needsYou hold", isDraft: false, working: false, headSha: H3, verdict: "pass", ci: "green", conflicting: false, approved: false, signal: null },
      ],
      blocked: [], ready: [], waiting: [], open: new Set(), unanswered: [],
    },
    {
      queue: {
        prs: [],
        holds: [{ pr: 731, head: H3, stage: "refused", why: "branch protection", needsYou: true }],
      },
      runs: [{ role: "implementer", state: "running", ref: { pr: 731, issue: 730 } }],
      reviews: new Map([[730, { planned: 2, sent: false, slots: [{ status: "running" }] }]]),
    },
  );
  assert.deepEqual(sum.awaitingReview.map((x) => x.number), []);
});
