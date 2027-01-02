// The state rename PendingDesign -> DesignReview keeps the old name working: the label reader, the state writer, the
// config check, the CLI and the labels check read it as the new name, and apm-flow migrate renames it in place.
// Everything runs on temporary directories and an in-memory gh; nothing reaches GitHub.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { validateConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { applyDesignReview, formatDesignReview, planDesignReview, renameInDoc, renameInText } from "../workflow/lib/config/migrate-design-review.mjs";
import { makeGh } from "../workflow/lib/github.mjs";
import { labelDrift, planSync } from "../workflow/lib/labels.mjs";
import { issueState, prLabel } from "../workflow/lib/ops.mjs";
import { labelNames, rawLabelNames } from "../shared/queue-order.mjs";
import { canonicalConfigStates, canonicalLabels, canonicalState } from "../shared/state-alias.mjs";
import { normalizeIssue, normalizePr } from "../workflow/lib/engine/snapshot.mjs";
import { STATES } from "../workflow/lib/protocol.mjs";
import { labelEdits } from "../server/logic.ts";
import { conditionMet } from "../workflow/lib/config/runtime.mjs";
import { legacyLabelWarnings } from "../workflow/lib/engine/control.mjs";

const OLD = "PendingDesign";
const NEW = "DesignReview";
const V073 = fs.readFileSync(new URL("./fixtures/apm.example.v0.7.3.yml", import.meta.url), "utf8");
const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-design-review-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// gh behind a runner that keeps labels per item and records each call.
function labelGh(initial) {
  const calls = [];
  const items = new Map(Object.entries(initial).map(([n, labels]) => [Number(n), [...labels]]));
  const runner = (_cmd, args) => {
    calls.push(args.join(" "));
    const m = /issues\/(\d+)(\/labels(?:\/(.+))?)?$/.exec(args.find((a) => /issues\/\d+/.test(a)) || "");
    if (!m) return "[]";
    const n = Number(m[1]);
    if (args.includes("POST")) items.get(n).push(args.find((a) => a.startsWith("labels[]=")).slice(9));
    else if (args.includes("DELETE")) items.set(n, items.get(n).filter((l) => l !== decodeURIComponent(m[3])));
    else return JSON.stringify({ number: n, labels: items.get(n).map((name) => ({ name })) });
    return "{}";
  };
  return { calls, items, ...makeGh("/repo", { runner }) };
}

test("canonical names: an old state name reads as the new one, other names stay, duplicates collapse", () => {
  assert.equal(canonicalState(OLD), NEW);
  assert.equal(canonicalState("pendingdesign"), NEW);
  assert.equal(canonicalState("Working"), "Working");
  assert.deepEqual(canonicalLabels([{ name: OLD }, { name: NEW }, { name: "Size:S" }]), [{ name: NEW, was: OLD }, { name: "Size:S" }]);
  assert.deepEqual(labelNames({ labels: [{ name: OLD }, "Working"] }), [NEW, "Working"]);
  assert.deepEqual(labelNames({ labels: [{ name: OLD }, { name: NEW }] }), [NEW]);
  assert.deepEqual(rawLabelNames({ labels: canonicalLabels([{ name: OLD }]) }), [OLD], "the name on GitHub stays readable for a writer");
});

test("snapshot: an issue and a PR with the old label carry the new name", () => {
  const issue = normalizeIssue({ number: 1, title: "t", labels: { nodes: [{ name: OLD }] } });
  assert.deepEqual(labelNames(issue), [NEW]);
  const pr = normalizePr({ number: 2, title: "t", isDraft: true, author: { login: "a" }, labels: { nodes: [{ name: OLD }] } });
  assert.deepEqual(labelNames(pr), [NEW]);
});

test("setState leaves one state: a move away from the design state removes the old label (AC-3)", () => {
  const g = labelGh({ 5: [OLD, "Size:S"], 6: ["Working"], 7: [OLD, NEW] });
  g.setState(5, STATES, "PendingReview");
  assert.deepEqual(g.items.get(5), ["Size:S", "PendingReview"]);
  g.setState(6, STATES, NEW);
  assert.deepEqual(g.items.get(6), [NEW]);
  g.setState(7, STATES, NEW);
  assert.deepEqual(g.items.get(7), [NEW], "both labels: the old one goes");
  // A caller that holds the snapshot labels passes them as `have`: the name on GitHub still decides.
  const h = labelGh({ 8: [OLD] });
  h.setState(8, STATES, "Working", { have: canonicalLabels([{ name: OLD }]) });
  assert.deepEqual(h.items.get(8), ["Working"]);
});

test("board label edits: a move removes the old label name and adds the new one", () => {
  const states = ["Working", NEW, "PendingReview"];
  assert.deepEqual(labelEdits(states, [OLD, "Size:S"], "Working"), ["--add-label", "Working", "--remove-label", OLD]);
  assert.deepEqual(labelEdits(states, [OLD], NEW), ["--add-label", NEW, "--remove-label", OLD]);
  assert.deepEqual(labelEdits(states, ["Working"], "Working"), []);
});

test("config: a state label named PendingDesign loads with a warning that names the migration (AC-4)", () => {
  // The frozen v0.7.3 template names PendingDesign as a state label.
  const old = YAML.parse(V073.replace("[octocat]", "[alice]"));
  assert.ok(old.labels.some((l) => l.name === OLD && l.group === "state"));
  old.board = { ...old.board, unblockTo: OLD };
  const r = validateConfig(old);
  assert.ok(!r.errors.some((e) => /state labels|unblockTo/.test(e)), r.errors.join("; "));
  assert.ok(r.warnings.some((w) => /labels\[\d+\].*PendingDesign.*apm-flow migrate/.test(w)));
  assert.ok(r.warnings.some((w) => /board\.unblockTo.*apm-flow migrate/.test(w)));
  const entry = r.config.labels.find((l) => l.group === "state" && l.name === NEW);
  assert.deepEqual(entry.aliases, [OLD]);
  assert.equal(r.config.board.unblockTo, NEW);
});

test("config: a kit config with the new name has no warning", () => {
  const states = canonicalConfigStates({ labels: [{ name: NEW, group: "state" }], unblockTo: "Ready" });
  assert.deepEqual(states.warnings, []);
});

test("config: an old entry next to the new one is dropped", () => {
  const states = canonicalConfigStates({ labels: [{ name: OLD, group: "state" }, { name: NEW, group: "state" }] });
  assert.deepEqual(states.labels, [{ name: NEW, group: "state" }]);
  assert.equal(states.warnings.length, 1);
});

test("CLI: pr-label and issue-state accept the old name, write the new one and warn (AC-4)", () => {
  const g = labelGh({ 5: ["Working"] });
  const out = prLabel(g, 5, OLD, { labels: [] });
  assert.deepEqual(g.items.get(5), [NEW]);
  assert.match(out, /warning.*DesignReview.*apm-flow migrate/);
  const h = labelGh({ 6: ["Working"] });
  const out2 = issueState(h, 6, OLD);
  assert.deepEqual(h.items.get(6), [NEW]);
  assert.match(out2, /warning/);
  assert.throws(() => issueState(h, 6, "Nope"), /Use one of .*DesignReview/);
});

test("labels check: a repository with the old label is named with the migration command (AC-6)", () => {
  const catalog = [{ name: NEW, group: "state", color: "C5DEF5", description: "d", aliases: [OLD] }];
  const drift = labelDrift([{ name: OLD, color: "C5DEF5", description: "d" }], catalog);
  assert.equal(drift.length, 1);
  assert.match(drift[0], /rename PendingDesign -> DesignReview.*apm-flow migrate/);
  assert.deepEqual(planSync([{ name: OLD, color: "C5DEF5", description: "d" }], catalog).steps.map((s) => s.op), ["rename"], "labels sync renames in place");
  const both = labelDrift([{ name: OLD, color: "C5DEF5", description: "d" }, { name: NEW, color: "C5DEF5", description: "d" }], catalog);
  assert.equal(both.length, 1);
  assert.match(both[0], /PendingDesign.*apm-flow migrate/);
  assert.deepEqual(labelDrift([{ name: NEW, color: "C5DEF5", description: "d" }], catalog), []);
});

test("renameInDoc: the entry and unblockTo change, comments stay, a second pass changes nothing", () => {
  const text = `# keep\nboard:\n  unblockTo: ${OLD}\nlabels:\n  # the design state\n  - {name: ${OLD}, group: state, color: "C5DEF5"}\n  - {name: Working, group: state, color: "FBCA04"}\n`;
  const doc = YAML.parseDocument(text);
  assert.equal(renameInDoc(doc), 2);
  const out = String(doc);
  assert.match(out, /# keep/);
  assert.match(out, /# the design state/);
  const parsed = YAML.parse(out);
  assert.equal(parsed.board.unblockTo, NEW);
  assert.deepEqual(parsed.labels[0], { name: NEW, group: "state", color: "C5DEF5", aliases: [OLD] });
  assert.equal(renameInDoc(YAML.parseDocument(out)), 0);
});

// The lines of `b` that are not in `a` at the same position, for a text edit that keeps the line count.
const changedLines = (a, b) => b.split("\n").filter((l, i) => l !== a.split("\n")[i]);

test("renameInText: only the migrated text changes; the layout of every other line stays (#2885)", () => {
  const rest = `  # long folded text\n  artifact: >-\n    one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen\n    eighteen\nissueTypes: [Bug, Feature, Task]\n`;
  const text = `board:\n  unblockTo: ${OLD}          # aligned comment\n  verdictPattern: "verdict|review"  # another\nlabels:\n  - {name: Ready, group: state, color: "0E8A16", description: "Ready for an agent to pick up, with a description longer than eighty columns"}\n  - {name: ${OLD}, group: state, color: "C5DEF5"}\nverification:\n${rest}`;
  const { text: out, count } = renameInText(text);
  assert.equal(count, 2);
  assert.deepEqual(changedLines(text, out), [`  unblockTo: ${NEW}          # aligned comment`, `  - {name: ${NEW}, group: state, color: "C5DEF5", aliases: [${OLD}]}`]);
  assert.ok(out.endsWith(rest));
  assert.deepEqual(renameInText(out), { text: out, count: 0 });
});

test("renameInText: a block entry, quotes, an alias list and CRLF keep their form (#2885)", () => {
  const text = `labels:\r\n  - name: "${OLD}" # old\r\n    group: state\r\n    aliases: [Design]\r\n  - name: '${OLD.toLowerCase()}'\r\n    group: state\r\n    color: "C5DEF5"   # kept\r\n`;
  const { text: out } = renameInText(text);
  assert.equal(out, `labels:\r\n  - name: "${NEW}" # old\r\n    group: state\r\n    aliases: [Design, ${OLD}]\r\n  - name: '${NEW}'\r\n    group: state\r\n    color: "C5DEF5"   # kept\r\n    aliases: [${OLD.toLowerCase()}]\r\n`);
});

test("renameInText: next to the new entry, the old entry's lines go and the rest stays (#2885)", () => {
  const text = `labels:\n  - {name: ${NEW}, group: state, color: "C5DEF5"}\n  - {name: ${OLD}, group: state, color: "C5DEF5"} # old\n  - name: ${OLD}\n    group: state\n  - {name: Blocked, group: state}\n`;
  assert.deepEqual(renameInText(text), { text: `labels:\n  - {name: ${NEW}, group: state, color: "C5DEF5"}\n  - {name: Blocked, group: state}\n`, count: 2 });
});

test("renameInText: a form that the text edit does not cover writes the full document with the same data (#2885)", () => {
  const text = `labels: [{name: Ready, group: state}, {name: ${NEW}, group: state}, {name: ${OLD}, group: state}]\n`;
  const doc = YAML.parseDocument(text);
  renameInDoc(doc);
  assert.deepEqual(renameInText(text), { text: String(doc), count: 1 });
});

function repoFixture(t) {
  const home = tmp(t);
  const root = tmp(t);
  const env = { ...process.env, APM_CONFIG_HOME: home, XDG_STATE_HOME: tmp(t) };
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  const example = path.join(root, ".github", "apm.example.yml");
  fs.writeFileSync(example, `board:\n  unblockTo: ${OLD}\nlabels:\n  - {name: ${OLD}, group: state, color: "C5DEF5"}\n`);
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => Date.parse("2027-01-02T00:00:00Z") });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("main"), `board:\n  unblockTo: ${OLD}\n`);
  return { store, example };
}

function fakeGh(labels, items) {
  const calls = [];
  return {
    calls,
    labels,
    items,
    list: (p) => {
      if (p.startsWith("repos/{owner}/{repo}/labels")) return labels.map((l) => ({ ...l }));
      const m = /labels=([^&]+)/.exec(p);
      const want = m ? decodeURIComponent(m[1]) : null;
      return items.filter((i) => i.state === "open" && i.labels.includes(want)).map((i) => ({ number: i.number, ...(i.pull_request ? { pull_request: {} } : {}) }));
    },
    json: () => null,
    openPrs: () => [],
    gh: (...a) => {
      calls.push(a.join(" "));
      const rename = /labels\/(.+)$/.exec(a.find((x) => /labels\//.test(x)) || "");
      const to = a.find((x) => x.startsWith("new_name="));
      if (rename && to) {
        const from = decodeURIComponent(rename[1]);
        labels.find((l) => l.name === from).name = to.slice(9);
        for (const i of items) i.labels = i.labels.map((l) => (l === from ? to.slice(9) : l));
      }
    },
    setState: (n, states, to) => {
      calls.push(`setState ${n} ${to}`);
      const i = items.find((x) => x.number === n);
      i.labels = [...i.labels.filter((l) => l !== OLD), to];
    },
  };
}

test("migrate: a dry run lists the steps and writes nothing; apply renames in place; a second run is empty (AC-5)", (t) => {
  const { store, example } = repoFixture(t);
  const gh = fakeGh([{ name: OLD, color: "C5DEF5" }], [{ number: 1, state: "open", labels: [OLD] }, { number: 2, state: "closed", labels: [OLD] }]);
  const plan = planDesignReview({ store, gh });
  assert.equal(plan.rename, OLD);
  assert.deepEqual(plan.config.map((c) => c.kind).sort(), ["example", "profile"]);
  assert.match(formatDesignReview(plan), /would rename the label PendingDesign to DesignReview/);
  assert.deepEqual(gh.calls, []);
  assert.match(fs.readFileSync(example, "utf8"), /PendingDesign/);

  const done = applyDesignReview(plan, { store, gh, by: "test", now: () => Date.parse("2027-01-02T00:00:00Z") });
  assert.deepEqual(done, { rename: true, items: 0, config: 2 });
  assert.deepEqual(gh.items.map((i) => i.labels), [[NEW], [NEW]], "open and closed items follow the renamed label");
  const doc = YAML.parse(fs.readFileSync(example, "utf8"));
  assert.equal(doc.board.unblockTo, NEW);
  assert.deepEqual(doc.labels[0].aliases, [OLD]);
  assert.ok(fs.readdirSync(path.join(store.dir, "backup")).some((f) => f.startsWith("main.yml.")), "a profile backup is kept");

  const again = planDesignReview({ store, gh });
  assert.match(formatDesignReview(again), /nothing to migrate/);
});

test("migrate: with both labels nothing is renamed and the open items move", (t) => {
  const { store } = repoFixture(t);
  const gh = fakeGh([{ name: OLD, color: "C5DEF5" }, { name: NEW, color: "C5DEF5" }], [{ number: 1, state: "open", labels: [OLD] }, { number: 2, state: "open", pull_request: {}, labels: [OLD, "Size:S"] }, { number: 3, state: "closed", labels: [OLD] }]);
  const plan = planDesignReview({ store, gh });
  assert.equal(plan.rename, false);
  assert.deepEqual(plan.items.map((i) => i.number), [1, 2]);
  applyDesignReview(plan, { store, gh, by: "test" });
  assert.ok(!gh.calls.some((c) => c.includes("new_name")));
  assert.deepEqual(gh.items.map((i) => i.labels), [[NEW], ["Size:S", NEW], [OLD]]);
});

function branchGh(branches) {
  const gh = fakeGh([{ name: NEW, color: "C5DEF5" }], []);
  gh.openPrs = () => Object.keys(branches).map((b, i) => ({ number: i + 1, headRefName: b }));
  gh.json = (...a) => {
    const ref = decodeURIComponent(/ref=(.+)$/.exec(a[1])[1]);
    return { content: Buffer.from(branches[ref]).toString("base64") };
  };
  return gh;
}

const MIGRATED = `labels:\n  - {name: ${NEW}, group: state, aliases: [${OLD}]}\n`;

test("migrate: the dry-run note names only the open PRs whose branch config still has the old state name (#2890)", (t) => {
  const { store } = repoFixture(t);
  const gh = branchGh({ migrated: MIGRATED, old: `labels:\n  - {name: ${OLD}, group: state}\n`, unblock: `board:\n  unblockTo: ${OLD}\n` });
  const note = planDesignReview({ store, gh }).notes.find((n) => /open PRs whose branch/.test(n));
  assert.match(note, /#2 \(old\), #3 \(unblock\)$/);
  assert.doesNotMatch(note, /migrated/);
});

test("migrate: no branch note when every open PR branch config is migrated (#2890)", (t) => {
  const { store } = repoFixture(t);
  const gh = branchGh({ a: MIGRATED, b: `board:\n  unblockTo: ${NEW}\n` });
  assert.ok(!planDesignReview({ store, gh }).notes.some((n) => /open PRs whose branch/.test(n)));
});

test("migrate: a label spelled in another case blocks with the fix", (t) => {
  const { store } = repoFixture(t);
  const gh = fakeGh([{ name: OLD, color: "C5DEF5" }, { name: "designreview", color: "C5DEF5" }], []);
  assert.match(planDesignReview({ store, gh }).blockers[0], /rename it to exactly "DesignReview"/);
});

test("setState: an old spelling in another letter case is removed by its exact name (#2860)", () => {
  const g = labelGh({ 5: ["pendingdesign", NEW], 6: ["pendingdesign"] });
  g.setState(5, [NEW], NEW);
  assert.deepEqual(g.items.get(5), [NEW]);
  g.setState(6, STATES, "Working");
  assert.deepEqual(g.items.get(6), ["Working"]);
});

test("migrate: the current repository config path is rewritten on apply and a second run is empty (#2860)", (t) => {
  const root = tmp(t);
  const env = { ...process.env, APM_CONFIG_HOME: tmp(t), XDG_STATE_HOME: tmp(t) };
  const file = path.join(root, ".github", "apm", "config.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `labels:\n  - {name: ${OLD}, group: state, color: "C5DEF5"}\n`);
  const store = new ConfigStore({ root, slug: "acme/widgets", env, now: () => Date.parse("2027-01-02T00:00:00Z") });
  const plan = planDesignReview({ store, gh: null });
  assert.deepEqual(plan.config.map((c) => c.kind), ["repo"]);
  assert.match(formatDesignReview(plan), /would rewrite 1 state name\(s\) in repo/);
  assert.deepEqual(applyDesignReview(plan, { store, gh: null, by: "test" }), { rename: false, items: 0, config: 1 });
  assert.deepEqual(YAML.parse(fs.readFileSync(file, "utf8")).labels[0], { name: NEW, group: "state", color: "C5DEF5", aliases: [OLD] });
  assert.match(formatDesignReview(planDesignReview({ store, gh: null })), /nothing to migrate/);
});

test("deferral: a condition stored with the old name matches an item with either spelling (#2860)", () => {
  const until = { labelled: OLD };
  assert.equal(conditionMet(until, labelNames({ labels: [{ name: OLD }] })), true, "the old label, read as the new name");
  assert.equal(conditionMet(until, [NEW]), true, "after migration");
  assert.equal(conditionMet({ labelled: NEW }, labelNames({ labels: [{ name: OLD }] })), true);
  assert.equal(conditionMet(until, ["Working"]), false);
});

test("engine health: an old state label on a live item with a current config gives one migration warning (#2860)", () => {
  assert.deepEqual(legacyLabelWarnings({ issues: [{ number: 1, labels: [{ name: "Ready" }] }], prs: [] }), []);
  const w = legacyLabelWarnings({ issues: [{ number: 1, labels: [{ name: OLD }] }], prs: [{ number: 2, labels: canonicalLabels([{ name: OLD }]) }] });
  assert.equal(w.length, 1);
  assert.match(w[0], /2 open item\(s\).*PendingDesign -> DesignReview.*apm-flow migrate/);
});

test("pr-label: a failed verdict sync keeps the migration warning (#2860)", () => {
  const g = labelGh({ 5: ["Working"] });
  const failing = { ...g, json: (...a) => (a[0] === "pr" ? (() => { throw new Error("gh: HTTP 502"); })() : g.json(...a)) };
  const out = prLabel(failing, 5, OLD, { labels: [{ name: "Verdict:Pass", group: "verdict" }] });
  assert.deepEqual(g.items.get(5), [NEW]);
  assert.match(out, /warning.*apm-flow migrate/);
  assert.match(out, /verdict label not synced: gh: HTTP 502/);
});
