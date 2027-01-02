import assert from "node:assert/strict";
import { test } from "node:test";
import { cardTags, chipText, issueChips, showPlannedTag } from "../shared/chips.ts";
import type { RepoLabel } from "../shared/request.ts";

const L = (name: string, group: RepoLabel["group"]): RepoLabel => ({ name, group, description: "" });
const repo = [L("Priority:P0", "priority"), L("Priority:P1", "priority"), L("Priority:P2", "priority"), L("Size:S", "size"), L("Size:M", "size"),
  L("Explore", "mode"), L("Design", "mode"), L("Area:Board", "area"), L("Working", "state")];
const text = (c: { text: string }[]) => c.map((x) => x.text);

test("chips run priority, size, type, mode; area and state labels give none", () => {
  const c = issueChips(["Working", "Area:Board", "Design", "Size:M", "Priority:P1"], "Bug", repo, null, 9);
  assert.deepEqual(text(c.shown), ["P1", "Size M", "Bug", "Design"]);
  assert.deepEqual(c.shown.map((x) => x.kind), ["priority", "size", "type", "mode"]);
  assert.deepEqual(c.more, []);
});

test("the two highest priorities are emphasized, by the repository's own order", () => {
  const e = (l: string) => issueChips([l], null, repo).shown[0].emphasis;
  assert.deepEqual([e("Priority:P0"), e("Priority:P1"), e("Priority:P2")], [0, 1, null]);
  const own = [L("Urgent", "priority"), L("Soon", "priority"), L("Later", "priority")];
  assert.equal(issueChips(["Urgent"], null, own).shown[0].emphasis, 0);
  assert.equal(issueChips(["Later"], null, own).shown[0].text, "Later");
});

test("a bounded row: the rest is counted in more, in order", () => {
  const c = issueChips(["Priority:P0", "Size:S", "Explore"], "Task", repo);
  assert.deepEqual(text(c.shown), ["P0", "Size S", "Task"]);
  assert.deepEqual(text(c.more), ["Explore"]);
  assert.deepEqual(issueChips(["Priority:P0"], null, repo, null, 0).shown, []);
});

test("a repository without a group, or an issue without labels, shows no chip for it", () => {
  assert.deepEqual(issueChips(["Priority:P0", "Size:S"], null, []), { shown: [], more: [] });
  assert.deepEqual(issueChips([], null, repo), { shown: [], more: [] });
  assert.deepEqual(text(issueChips(["Size:S"], null, [L("Size:S", "size")]).shown), ["Size S"]);
});

test("a label's key is dropped from its text", () => {
  assert.equal(chipText("Priority:P0"), "P0");
  assert.equal(chipText("Urgent"), "Urgent");
  assert.equal(chipText("Priority:"), "Priority:");
});

test("a mode chip equal to the stage chip is left out before the row is cut; a type of that name stays", () => {
  const c = issueChips(["Priority:P0", "Size:S", "Design"], "Bug", repo, "Design");
  assert.deepEqual([text(c.shown), c.more], [["P0", "Size S", "Bug"], []]);
  assert.deepEqual(text(issueChips([], "Design", repo, "Design").shown), ["Design"]);
});

test("labels of one group follow the repository's order, not the issue's", () => {
  assert.deepEqual(text(issueChips(["Size:M", "Size:S"], null, repo).shown), ["Size S", "Size M"]);
});

test("Manual mode label is excluded from issueChips because cards show a dedicated Manual badge", () => {
  const withManual = [...repo, L("Manual", "mode")];
  const c = issueChips(["Priority:P1", "Size:M", "Design", "Manual"], "Feature", withManual, null, 9);
  assert.deepEqual(text(c.shown), ["P1", "Size M", "Feature", "Design"]);
  assert.deepEqual(c.more, []);
});

test("the card shows every priority, the size and Design, but no type or other mode", () => {
  const c = issueChips(["Priority:P2", "Size:M", "Design", "Explore"], "Bug", repo, null, 2);
  assert.deepEqual(text(cardTags(c)), ["P2", "Size M", "Design"]);
  assert.deepEqual(text(cardTags(issueChips(["Priority:P0"], "Task", repo))), ["P0"]);
  assert.deepEqual(cardTags(issueChips([], "Task", repo)), []);
});

test("cardTags omits a tag matching the stage chip so optimistic moves never duplicate Design (#2901)", () => {
  const c = issueChips(["Priority:P1", "Size:M", "Design"], "Feature", repo, null, 9);
  assert.deepEqual(text(cardTags(c, "Design")), ["P1", "Size M"]);
  assert.deepEqual(text(cardTags(c, "Coding")), ["P1", "Size M", "Design"]);
  assert.deepEqual(text(cardTags(c, null)), ["P1", "Size M", "Design"]);
});

test("the Planned chip shows for a planned issue before dispatch, and clears in a working state or with a breakdown (#1770)", () => {
  const card = (over: object = {}) => ({ planned: true, breakdown: null, state: "Ready", ...over });
  for (const state of ["Backlog", "Ready", "Triage", "Blocked", null]) assert.equal(showPlannedTag(card({ state })), true, String(state));
  for (const state of ["Working", "DesignReview", "PendingReview"]) assert.equal(showPlannedTag(card({ state })), false, state);
  assert.equal(showPlannedTag(card({ planned: false })), false);
  assert.equal(showPlannedTag(card({ state: "Blocked", breakdown: { done: 1, total: 3 } })), false);
});
