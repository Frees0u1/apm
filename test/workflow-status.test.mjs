import assert from "node:assert/strict";
import test from "node:test";
import { formatSummary, needsUser, scan, summarize } from "../workflow/lib/status.mjs";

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

test("scan and summarize: the Ready queue shows rank and priority, waiting issues name their open dependencies", () => {
  const label = (n) => ({ name: n });
  const issues = [
    { number: 30, title: "newest", labels: [label("Ready")], body: "" },
    { number: 20, title: "waits", labels: [label("Ready"), label("Priority:P0")], body: "Depends on #10" },
    { number: 10, title: "prereq", labels: [label("Ready"), label("Priority:P2")], body: "" },
    { number: 15, title: "urgent", labels: [label("Ready"), label("Priority:P0")], body: "" },
  ];
  const config = {
    maintainers: ["m"], branchPrefix: "agent/issue-", dependsPattern: "Depends on #(\\d+)",
    labels: [{ name: "Priority:P0", group: "priority" }, { name: "Priority:P2", group: "priority" }],
  };
  const s = scan(config, { openIssues: () => issues, openPrs: () => [], issueItems: () => [] });
  const sum = summarize(s);
  assert.deepEqual(sum.nextUp.map((n) => [n.number, n.rank, n.why]), [
    [15, 1, "Priority:P0, then lowest issue number"],
    [10, 2, "Priority:P2, then lowest issue number"],
    [30, 3, "no priority, then lowest issue number"],
  ]);
  assert.deepEqual(sum.dependencyWait, [20]);
  assert.deepEqual(sum.dependencyWaitOn, [{ number: 20, on: [10] }]);
  const text = formatSummary(sum);
  assert.match(text, /1\. #15 Priority:P0, then lowest issue number/);
  assert.match(text, /Waiting on dependencies {2}#20 \(waiting on #10\)/);
});

test("scan and summarize: an open epic lists its items with state and a split item's children; needsUser ignores it", () => {
  const label = (n) => ({ name: n });
  const line = (n, t, key, tick = " ") => `- [${tick}] #${n} ${t} <!-- apm:child ${key} -->`;
  const issues = [
    { number: 5, title: "Board redesign", labels: [label("Backlog"), label("Epic")], body: ["Tracker", line(6, "Done item", "a", "x"), line(7, "Ready item", "b"), line(8, "Split item", "c")].join("\n") },
    { number: 7, title: "Ready item", labels: [label("Ready")], body: "" },
    { number: 8, title: "Split item", labels: [label("Blocked")], body: [line(9, "kid one", "k1", "x"), line(10, "kid two", "k2")].join("\n") },
  ];
  const config = { maintainers: ["m"], branchPrefix: "agent/issue-", dependsPattern: "Depends on #(\\d+)", labels: [] };
  const s = scan(config, { openIssues: () => issues, openPrs: () => [], issueItems: () => [] });
  const sum = summarize(s);
  assert.deepEqual(sum.epics, [{ number: 5, title: "Board redesign", done: 1, total: 3, items: [
    { number: 6, title: "Done item", state: "closed", breakdown: null },
    { number: 7, title: "Ready item", state: "Ready", breakdown: null },
    { number: 8, title: "Split item", state: "Blocked", breakdown: { done: 1, total: 2 } },
  ], parked: false, parkedIssues: [] }]);
  const lines = formatSummary(sum).split("\n");
  const at = lines.findIndex((l) => l.startsWith("Epics"));
  assert.equal(lines[at], "Epics        #5 Board redesign 1/3 items");
  assert.deepEqual(lines.slice(at + 1), ["  #6 Done item: closed", "  #7 Ready item: Ready", "  #8 Split item: Blocked, 1/2 children"]);
  assert.ok(lines.findIndex((l) => l.startsWith("Ready ")) < at, "the Epics lines come last");
  // The epic is no blocked or awaiting item: it never makes the summary need the user.
  assert.equal(needsUser(sum), false);
  assert.ok(JSON.parse(JSON.stringify(sum)).epics.length === 1);
});

test("AC-4/AC-5: a parked epic names its open items and split children, takes them out of the Ready rank, and needs no user", () => {
  const label = (n) => ({ name: n });
  const line = (n, t, key) => `- [ ] #${n} ${t} <!-- apm:child ${key} -->`;
  const issues = [
    { number: 5, title: "Parked epic", labels: [label("Backlog"), label("Epic"), label("Epic:Parked")], body: ["Tracker", line(7, "Item", "a"), line(8, "Split item", "b")].join("\n") },
    { number: 7, title: "Item", labels: [label("Ready")], body: "" },
    { number: 8, title: "Split item", labels: [label("Blocked")], body: line(9, "Kid", "k") },
    { number: 9, title: "Kid", labels: [label("Ready")], body: "" },
    { number: 12, title: "Free", labels: [label("Ready")], body: "" },
    { number: 13, title: "Open epic", labels: [label("Backlog"), label("Epic")], body: ["Tracker", line(14, "Not parked", "c")].join("\n") },
    { number: 14, title: "Not parked", labels: [label("Ready")], body: "" },
  ];
  const config = { maintainers: ["m"], branchPrefix: "agent/issue-", dependsPattern: "Depends on #(\\d+)", labels: [] };
  const sum = summarize(scan(config, { openIssues: () => issues, openPrs: () => [], issueItems: () => [] }));
  assert.deepEqual(sum.nextUp.map((n) => n.number), [12, 14]);
  assert.deepEqual(sum.epics.map((e) => [e.number, e.parked, e.parkedIssues.map((p) => p.number)]), [[5, true, [7, 8, 9]], [13, false, []]]);
  assert.match(formatSummary(sum), /Epics {8}#5 Parked epic 0\/2 items \(parked: no new work on #7, #8, #9\)/);
  assert.equal(needsUser(sum), false);
});
