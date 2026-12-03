import assert from "node:assert/strict";
import { test } from "node:test";
import { checksOf, labelEdits, prColumn } from "../server/logic.ts";

const S = ["Backlog", "Todo", "Doing"];

test("移动只换状态标签，保留其它标签", () => {
  assert.deepEqual(labelEdits(S, ["bug", "Backlog"], "Doing"), ["--add-label", "Doing", "--remove-label", "Backlog"]);
  assert.deepEqual(labelEdits(S, ["Todo", "Doing"], "Doing"), ["--remove-label", "Todo"]); // 修复多状态
  assert.deepEqual(labelEdits(S, ["Doing"], "Doing"), []);
  assert.deepEqual(labelEdits(S, [], "Todo"), ["--add-label", "Todo"]);
});

test("PR 按我最新的结论分列，评论不算结论", () => {
  const r = (login: string, state: string) => ({ author: { login }, state });
  assert.equal(prColumn({ isDraft: true, reviews: [r("me", "APPROVED")] }, "me"), "draft");
  assert.equal(prColumn({ isDraft: false, reviews: [r("me", "CHANGES_REQUESTED"), r("me", "APPROVED"), r("me", "COMMENTED")] }, "me"), "approved");
  assert.equal(prColumn({ isDraft: false, reviews: [r("me", "APPROVED"), r("me", "CHANGES_REQUESTED")] }, "me"), "changes");
  assert.equal(prColumn({ isDraft: false, reviews: [r("other", "APPROVED")] }, "me"), "review");
  assert.equal(prColumn({ isDraft: false, reviews: [{ author: null, state: "APPROVED" }] }, "me"), "review");
});

test("检查汇总", () => {
  assert.equal(checksOf([]), "none");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }]), "fail");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }]), "pending");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { state: "SUCCESS" }, { conclusion: "SKIPPED" }]), "pass");
});
