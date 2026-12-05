import assert from "node:assert/strict";
import test from "node:test";
import { audit, issueState, labelsCheck, prLabel } from "../workflow/lib/ops.mjs";

// A fake gh holding one item's labels; setState behaves like the real one (add first, then drop the other states).
const fake = (labels) => {
  const have = new Set(labels);
  return {
    setState: (_n, states, to) => {
      if (to) have.add(to);
      for (const l of [...have]) if (states.includes(l) && l !== to) have.delete(l);
    },
    json: () => ({ labels: [...have].map((name) => ({ name })) }),
  };
};

test("issueState leaves exactly one state label and keeps the others", () => {
  assert.equal(issueState(fake(["Working", "bug", "Size:M"]), 70, "Blocked"), "bug, Size:M, Blocked");
  assert.throws(() => issueState(fake([]), 70, "Nope"), /Use one of/);
});

test("a PR can be labeled Blocked", () => {
  assert.equal(prLabel(fake(["PendingReview"]), 87, "Blocked", { labels: [] }), "Blocked");
});

test("labelsCheck and audit report an open PR still Blocked while its issue is not", () => {
  const labels = ["PendingPick", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state", color: "ededed", description: "" }));
  const config = { branchPrefix: "agent/issue-", issueTypes: [], nativeStatus: false, labels };
  const makeGh = (issueLabels) => {
    const all = [
      { number: 70, state: "open", labels: issueLabels.map((name) => ({ name })), body: "" },
      { number: 87, state: "open", pull_request: { url: "https://example/87" }, labels: [{ name: "Blocked" }] },
      { number: 88, state: "open", pull_request: { url: "https://example/88" }, labels: [{ name: "Blocked" }] },
    ];
    return {
      list: (url) => (url.includes("/labels") ? labels : all),
      openIssues: () => all.filter((i) => !i.pull_request),
      openPrs: () => [
        { number: 87, headRefName: "agent/issue-70", isCrossRepository: false },
        { number: 88, headRefName: "agent/issue-70", isCrossRepository: true },
      ],
      issueItems: () => [{ body: "<!-- apm:blocked -->\n**Reason**" }],
    };
  };

  const stale = makeGh(["PendingPick"]);
  assert.deepEqual(labelsCheck(config, stale).problems, [
    "PR #87: Blocked while issue #70 is PendingPick (run apm-flow pr-label 87 <state>)",
  ]);
  assert.deepEqual(audit(config, stale, { dryRun: true }), [
    "labels: PR #87: Blocked while issue #70 is PendingPick (run apm-flow pr-label 87 <state>)",
  ]);

  const synced = makeGh(["Blocked"]);
  assert.deepEqual(labelsCheck(config, synced).problems, []);
  assert.deepEqual(audit(config, synced, { dryRun: true }), []);
});
