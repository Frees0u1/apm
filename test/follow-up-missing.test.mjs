import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { namesGuardedPath } from "../workflow/lib/rules.mjs";
import { followUpMissing } from "../workflow/lib/cli/local.mjs";
import { decide, describeDecision, openDecisions, readDecision } from "../workflow/lib/engine/decisions.mjs";
import {
  answerMissingItems, collectMissingItems, currentMissingItems, markAllowed, missingExplanation, openFollowUpMissingCard, readOnlyProposal,
} from "../workflow/lib/engine/follow-up-missing.mjs";
import { addFollowUp, formatFollowUp, getFollowUp, ignoreMissing, listFollowUps, recordFollowUpReport } from "../workflow/lib/engine/follow-ups.mjs";
import { applyDecision } from "../workflow/lib/engine/stalled.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";

const NOW = Date.parse("2026-12-28T10:00:00Z");

function makeEngine() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fu-missing-"));
  let clock = NOW;
  const store = new ConfigStore({ root: tmp, env: { APM_CONFIG_HOME: tmp }, slug: "acme/widgets", now: () => clock });
  const state = stateOf(tmp);
  return {
    dir: tmp, state, store, config: { maintainers: ["alice"], dispatch: { provider: "claude" } },
    now: () => clock, cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

const item = (what, extra = {}) => ({ what, reason: "the run could not read it", provider: "claude", source: "broker", ...extra });
const report = (missing) => ({ v: 3, run: "r1", status: "needs-attention", summary: "s", needsYou: [], items: [], metrics: [], missing, changes: [], action: null });

function withFollowUp(engine, missing) {
  const f = addFollowUp(engine.state, { title: "T", question: "Q" }, { by: "alice", now: NOW });
  recordFollowUpReport(engine.state, f.id, report(missing), { run: "r1", now: NOW });
  return f;
}

it("recognizes Tier 0 denials even when no path survives", () => {
  const engine = makeEngine();
  try {
    const missing = ["gh pr merge", "git push origin main", "mcp paseo/cancel_agent"].map((what) => item(what));
    const denials = [{ shape: "Read", rule: "invariant:credentials" }];
    const items = collectMissingItems(engine, null, { missing, denials });
    assert.equal(items.length, 4);
    for (const entry of items) assert.equal(entry.whyMsg.key, "kit.followUpMissing.why.tier0", entry.key);
    const [reported] = collectMissingItems(engine, null, {
      missing: [item("Read", { source: "sandbox", reason: "invariant:credentials" })],
    });
    assert.equal(reported.whyMsg.key, "kit.followUpMissing.why.unmatched");
  } finally {
    engine.cleanup();
  }
});

it("recognizes paths in prose and skips search patterns and run worktrees", () => {
  for (const text of ["Denied ~/.paseo.", "Read ~/.ssh;", "[~/.aws]", "【~/.paseo】", "拒读~/.paseo下的日志", "~/.paseo/worktrees/id/.."]) {
    assert.equal(namesGuardedPath(text), true, text);
  }
  for (const text of ["rg -n 'read ~/.paseo/log' src", "cd repo && rg -n ~/.ssh src", "~/.paseo/./worktrees/id/name", "~/.paseo//worktrees/id/name"]) {
    assert.equal(namesGuardedPath(text), false, text);
  }
  assert.equal(namesGuardedPath("rg 'read ~/.ssh' ~/.paseo/log"), true);
});

it("explains missing items before the run text is sanitized", () => {
  const engine = makeEngine();
  try {
    const missing = [
      item("daemon log", { source: "sandbox", reason: "权限设置拒读 ~/.paseo 下的日志" }),
      item("cat ~/.paseo/daemon.log"), item("rm"), item("fetch https://example.com"),
      item("sort"), item("the team's board"), item("head"),
    ];
    const items = collectMissingItems(engine, null, { missing });
    for (const [index, code] of ["tier0", "tier0", "write", "network", "program", "unmatched"].entries()) {
      assert.equal(items[index].whyMsg.key, "kit.followUpMissing.why." + code);
      assert.match(items[index].why, /follow-up edit .*ignore/);
      assert.equal(items[index].sandboxNote, undefined);
    }
    assert.equal(items[6].why, undefined);
    assert.equal(items[6].grantable, true);
    assert.equal(namesGuardedPath("cat ~/.paseo/worktrees/id/name/log"), false);
    assert.equal(namesGuardedPath("rg -n '.ssh' src"), false);
    assert.equal(namesGuardedPath("cat src/example.paseo/log"), false);
    assert.equal(namesGuardedPath("cat ~/.paseo/worktrees/id/../log"), true);
    engine.config.report = { language: "zh-CN" };
    const cli = { options: () => [] };
    const args = { engine, id: "fu-1", fm: { currentMissingItems: () => items, missingExplanation } };
    assert.match(followUpMissing(cli, args).out, /第 0 级规则/);
    assert.deepEqual(followUpMissing(cli, { ...args, json: true }).json.items, items);
  } finally {
    engine.cleanup();
  }
});

describe("readOnlyProposal", () => {
  it("accepts a read-only command", () => {
    assert.deepEqual(readOnlyProposal("head"), { shape: "head", pattern: "head *" });
    assert.deepEqual(readOnlyProposal("wc"), { shape: "wc", pattern: "wc *" });
  });

  it("refuses a write, a network call, gh-write, Tier 0 and a shape that cannot be granted", () => {
    // Programs that read by default but write or run something with an option an entry would allow (finding 1 of the review).
    for (const shape of ["git branch", "git tag", "git remote", "git reflog", "git log", "git diff", "git grep", "git status", "sort", "uniq", "rg", "rg foo", "grep", "find", "file"]) {
      assert.equal(readOnlyProposal(shape), null, shape);
    }
    for (const shape of ["tee out.txt", "cp a b", "mkdir x", "rm", "curl example.com", "fetch example.com", "gh pr merge", "gh pr", "git push", "sudo ls", "mcp srv/tool", "cat .env", "bash -c", "unrecognized command foo", "", "x && y"]) {
      assert.equal(readOnlyProposal(shape), null, shape);
    }
    assert.equal(readOnlyProposal(undefined), null);
  });
});

describe("the card", () => {
  it("opens once per new item and never for an ignored item", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, [item("head")]);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    assert.ok(id);
    const card = readDecision(engine.state, id);
    assert.equal(card.kind, "follow-up-missing");
    assert.equal(card.key, `follow-up-missing:${f.id}`);
    assert.equal(card.maintainerOnly, true);
    assert.deepEqual(card.options.map((o) => o.id), ["allow", "edit", "ignore"]);
    assert.match(card.options[1].effect, new RegExp(`apm-flow follow-up edit ${f.id}`));
    assert.equal(card.context.items[0].pattern, "head *");
    assert.equal(card.context.items[0].count7d, 0);
    // The same items again: no new card.
    assert.equal(openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [item("head")], denials: [] }), null);
    // A new item opens the card again, and the open card keeps the old item.
    const again = openFollowUpMissingCard(engine, f.id, { run: "r3", missing: [item("head"), item("wc")], denials: [] });
    assert.ok(again);
    assert.deepEqual(readDecision(engine.state, again).context.items.map((i) => i.key), ["head *", "wc *"]);
    assert.equal(openDecisions(engine.state).filter((d) => d.kind === "follow-up-missing").length, 1);
    // An item allowed by a CLI answer since the card opened does not come back on the updated card.
    engine.store.addPermissionEntry({ role: "follow-up", match: "head *", decision: "allow", scope: "local", by: "alice" });
    const third = openFollowUpMissingCard(engine, f.id, { run: "r3b", missing: [item("head"), item("wc"), item("cat")], denials: [] });
    assert.deepEqual(readDecision(engine.state, third).context.items.map((i) => i.key), ["wc *", "cat *"]);
    // An ignored item opens nothing.
    ignoreMissing(engine.state, f.id, ["cat *"]);
    assert.equal(openFollowUpMissingCard(engine, f.id, { run: "r4", missing: [item("cat")], denials: [] }), null);
  });

  it("keeps the sanitized reason of an item, and names permissions in the title only when every item is a refusal", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const other = item("gh issue view 7 --repo acme/other", { source: "other", reason: "GraphQL could not resolve the repository" });
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [other], denials: [] });
    const card = readDecision(engine.state, id);
    assert.equal(card.title, `${f.id}: the run could not read some items`);
    assert.equal(card.titleMsg.key, "kit.decision.followUpMissing.title.unread");
    assert.equal(card.context.items[0].grantable, false);
    assert.equal(card.context.items[0].count7d, 0);
    assert.equal(card.context.items[0].reason, "GraphQL could not resolve the repository");
    assert.equal(currentMissingItems(engine, f.id)[0].reason, "GraphQL could not resolve the repository", "the CLI reads the item the card holds");
    // A refusal alone keeps the permission title.
    const g = withFollowUp(engine, []);
    const gid = openFollowUpMissingCard(engine, g.id, { run: "r1", missing: [item("head")], denials: [] });
    assert.equal(readDecision(engine.state, gid).title, `${g.id}: missing permissions`);
    assert.equal(readDecision(engine.state, gid).titleMsg.key, "kit.decision.followUpMissing.title.permissions");
    // One non-refusal item on the card makes the title neutral.
    const mixed = openFollowUpMissingCard(engine, g.id, { run: "r2", missing: [item("head"), other], denials: [] });
    assert.equal(readDecision(engine.state, mixed).title, `${g.id}: the run could not read some items`);
  });

  it("gives the CLI the same reason as the card, and hides a private value in it", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const secret = "ghp_" + "a".repeat(36);
    const missing = [item("the board of the team", { source: "other", reason: `denied with token ${secret}` }), item("wc", { reason: "no rule" })];
    const f = withFollowUp(engine, missing);
    const items = collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing, denials: [] });
    assert.equal(items[1].reason, "no rule");
    assert.ok(!items[0].reason.includes(secret));
    const shown = currentMissingItems(engine, f.id);
    assert.deepEqual(shown.map((i) => i.reason), items.map((i) => i.reason));
    assert.equal(collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing: [item("head", { reason: undefined })], denials: [] })[0].reason, null);
  });

  it("takes the denials of the run, keeps an item with no safe shape as not grantable and offers no allow with nothing grantable", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("the board of the team")], denials: [{ shape: "rm", rule: "x" }, { shape: "wc", rule: "needs:wc" }] });
    const card = readDecision(engine.state, id);
    assert.equal(card.context.items.length, 3);
    assert.equal(card.context.items.find((i) => i.key === "wc *").source, "broker");
    // A broker denial has the rule that refused it, not a `reason`; the item shows the rule as its reason.
    assert.equal(card.context.items.find((i) => i.key === "wc *").reason, "needs:wc");
    assert.equal(card.context.items.find((i) => i.key === "the board of the team").grantable, false);
    assert.deepEqual(card.options.map((o) => o.id), ["allow", "edit", "ignore"]);
    const none = withFollowUp(engine, []);
    const id2 = openFollowUpMissingCard(engine, none.id, { run: "r1", missing: [item("the board of the team")], denials: [] });
    assert.deepEqual(readDecision(engine.state, id2).options.map((o) => o.id), ["edit", "ignore"]);
  });

  it("drops a broker denial of a write tool: a run with only an Edit denial opens no card, a Read or command denial still does (#2424 AC-3, AC-4)", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const only = [{ shape: "Edit", rule: "x" }];
    assert.deepEqual(collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing: [], denials: only }), []);
    assert.equal(openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [], denials: only }), null);
    assert.equal(openDecisions(engine.state).filter((d) => d.kind === "follow-up-missing").length, 0);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [], denials: [{ shape: "Edit", rule: "x" }, { shape: "wc", rule: "needs:wc" }, { shape: "Read", rule: "y" }] });
    assert.deepEqual(readDecision(engine.state, id).context.items.map((i) => i.key).sort(), ["Read", "wc *"]);
  });

  it("counts the matching requests of the last 7 days", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    engine.state.events.append({ kind: "permission", run: "r9", role: "follow-up", provider: "claude", request: "q1", decision: "deny", rule: "needs:head", subject: "head x" }, NOW - 3600_000);
    const f = withFollowUp(engine, [item("head")]);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    assert.equal(readDecision(engine.state, id).context.items[0].count7d, 1);
    assert.match(describeDecision(readDecision(engine.state, id)), /allows `head \*`, 1 in 7d/);
  });
});

describe("answers", () => {
  it("an allow answer writes the entries after the filter runs again; an agent cannot answer", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, [item("head")]);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    assert.throws(() => decide(engine.state, id, "allow", { by: "supervisor", fromAgent: true }), { code: "MAINTAINER_ONLY" });
    decide(engine.state, id, "allow", { by: "alice", maintainers: ["alice"] });
    applyDecision(engine, readDecision(engine.state, id), { authorized: true, now: NOW });
    assert.equal(readDecision(engine.state, id).answer.applied.what, "allow:head *");
    assert.ok(engine.store.localPermissions().some((e) => e.role === "follow-up" && (e.pattern ?? e.match) === "head *"));
    assert.deepEqual(currentMissingItems(engine, f.id), []);
  });

  it("refuses a card whose item the filter no longer accepts, and an unauthorized answer", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    const card = readDecision(engine.state, id);
    // A tampered context: a write command with a grantable-looking pattern.
    engine.state.decisions.put({ ...card, context: { ...card.context, items: [{ ...card.context.items[0], shape: "tee", pattern: "tee *", grantable: true }] } });
    decide(engine.state, id, "allow", { by: "alice", maintainers: ["alice"] });
    applyDecision(engine, readDecision(engine.state, id), { authorized: true, now: NOW });
    assert.equal(readDecision(engine.state, id).answer.applied.what, "rejected-unsafe");
    assert.equal(engine.store.localPermissions().length, 0);
    const id2 = openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [item("wc")], denials: [] });
    decide(engine.state, id2, "allow", { by: "bob" });
    applyDecision(engine, readDecision(engine.state, id2), { authorized: false, now: NOW });
    assert.equal(readDecision(engine.state, id2).status, "open");
  });

  it("ignore stores the keys, edit writes nothing", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    decide(engine.state, id, "ignore", { by: "alice" });
    applyDecision(engine, readDecision(engine.state, id), { authorized: true, now: NOW });
    assert.deepEqual(getFollowUp(engine.state, f.id).ignoredMissing, ["head *"]);
    const id2 = openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [item("wc")], denials: [] });
    decide(engine.state, id2, "edit", { by: "alice" });
    applyDecision(engine, readDecision(engine.state, id2), { authorized: true, now: NOW });
    assert.equal(readDecision(engine.state, id2).answer.applied.what, "edit");
    assert.equal(engine.store.localPermissions().length, 0);
  });
});

describe("card lifecycle after an answer or a CLI answer", () => {
  it("an item comes back after an edit answer, while the same item on an open card opens nothing", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    decide(engine.state, id, "edit", { by: "alice" });
    applyDecision(engine, readDecision(engine.state, id), { authorized: true, now: NOW });
    const again = openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [item("head")], denials: [] });
    assert.ok(again, "the item is offered again after an edit answer");
    assert.equal(openFollowUpMissingCard(engine, f.id, { run: "r3", missing: [item("head")], denials: [] }), null);
  });

  it("a CLI answer on one item of the open card: the card then writes no second entry and no ignored item", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head"), item("wc"), item("cat")], denials: [] });
    answerMissingItems(engine, f.id, { allow: ["head *"], ignore: ["cat *"], by: "alice" });
    assert.equal(readDecision(engine.state, id).status, "open", "wc is still unresolved");
    decide(engine.state, id, "allow", { by: "alice", maintainers: ["alice"] });
    applyDecision(engine, readDecision(engine.state, id), { authorized: true, now: NOW });
    assert.equal(readDecision(engine.state, id).answer.applied.what, "allow:wc *");
    const patterns = engine.store.localPermissions().map((e) => e.pattern ?? e.match).sort();
    assert.deepEqual(patterns, ["head *", "wc *"]);
  });

  it("the CLI works on the items that the open card holds from an earlier report", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, [item("head")]);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head")], denials: [] });
    recordFollowUpReport(engine.state, f.id, report([item("wc")]), { run: "r2", now: NOW + 1 });
    openFollowUpMissingCard(engine, f.id, { run: "r2", missing: [item("wc")], denials: [] });
    assert.deepEqual(currentMissingItems(engine, f.id).map((i) => i.key).sort(), ["head *", "wc *"]);
    const first = answerMissingItems(engine, f.id, { allow: ["wc *"], by: "alice" });
    assert.equal(first.left.length, 1);
    assert.equal(openDecisions(engine.state).filter((d) => d.kind === "follow-up-missing").length, 1, "head is still open");
    answerMissingItems(engine, f.id, { allow: ["head *"], by: "alice" });
    assert.equal(openDecisions(engine.state).filter((d) => d.kind === "follow-up-missing").length, 0);
    assert.ok(id);
  });

  it("cuts the text only after the privacy check", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    const what = `${"y".repeat(90)} /Users/someone/secret/file`;
    const [one] = collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing: [item(what)], denials: [] });
    assert.ok(one.shape.length <= 100);
    assert.doesNotMatch(JSON.stringify(one), /Users/);
  });
});

describe("follow-up missing (CLI core)", () => {
  it("--allow adds an entry and show marks the item; --ignore stores the key; a record without the field reads empty", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, [item("head"), item("wc")]);
    assert.deepEqual(listFollowUps(engine.state)[0].ignoredMissing, []);
    const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [item("head"), item("wc")], denials: [] });
    assert.throws(() => answerMissingItems(engine, f.id, { allow: ["nope"], by: "alice" }), /no missing item/);
    const res = answerMissingItems(engine, f.id, { allow: ["head *"], by: "alice" });
    assert.deepEqual(res.allowed, ["head *"]);
    assert.equal(res.left.length, 1);
    const shown = formatFollowUp(markAllowed(engine, getFollowUp(engine.state, f.id)));
    assert.match(shown, /missing: head \(.*\(allowed\)/);
    assert.doesNotMatch(shown, /missing: wc \(.*\(allowed\)/);
    assert.equal(readDecision(engine.state, id).status, "open");
    answerMissingItems(engine, f.id, { ignore: ["wc *"], by: "alice" });
    assert.deepEqual(getFollowUp(engine.state, f.id).ignoredMissing, ["wc *"]);
    assert.equal(readDecision(engine.state, id).status, "dismissed");
  });

  it("refuses --allow of an item that is not grantable", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, [item("the board of the team")]);
    assert.throws(() => answerMissingItems(engine, f.id, { allow: ["the board of the team"], by: "alice" }), /not grantable/);
  });
});

describe("sandbox note", () => {
  it("shows only when an entry covers the item and the same provider reports it again from its sandbox", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const f = withFollowUp(engine, []);
    engine.store.addPermissionEntry({ role: "follow-up", match: "head *", decision: "allow", scope: "local", by: "alice" });
    const collect = (extra) => collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing: [item("head", extra)], denials: [] });
    const [shown] = collect({ source: "sandbox" });
    assert.match(shown.sandboxNote, /the sandbox of claude refuses this command; an entry cannot change that/);
    assert.equal(shown.whyMsg.key, "kit.followUpMissing.why.sandbox");
    assert.equal(collect({ source: "sandbox", reason: "Read ~/.paseo/log" })[0].sandboxNote, undefined);
    assert.equal(shown.grantable, false);
    // Another source, another provider: the covered item is dropped.
    assert.deepEqual(collect({ source: "broker" }), []);
    assert.deepEqual(collect({ source: "sandbox", provider: "codex" }), []);
    // No entry covers it: an ordinary proposal without a note.
    const [plain] = collectMissingItems(engine, getFollowUp(engine.state, f.id), { missing: [item("wc", { source: "sandbox" })], denials: [] });
    assert.equal(plain.sandboxNote, undefined);
    assert.equal(plain.grantable, true);
  });
});
