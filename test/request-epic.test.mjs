// `apm-flow request check|file` with an epic draft: validation, filing, resume and read-back, over a fake gh.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { markerOf, validateEpicDraft } from "../shared/intake.mjs";
import { checkRequest, fileRequest, formatCheck, formatFile } from "../workflow/lib/request.mjs";
import { fileChildren, filedChildren } from "../workflow/lib/children.mjs";

const CONFIG = {
  issueTypes: ["Bug", "Feature", "Task"],
  intake: { state: "Triage", guidance: "" },
  submit: { language: "en" },
  dependsPattern: "Depends on #(\\d+)",
  labels: [
    { name: "Triage", group: "state" },
    { name: "Backlog", group: "state" },
    { name: "Ready", group: "state" },
    { name: "Priority:P1", group: "priority" },
    { name: "Priority:P2", group: "priority" },
    { name: "Size:S", group: "size" },
    { name: "Size:M", group: "size" },
    { name: "Size:L", group: "size" },
    { name: "Epic", group: "mode" },
    { name: "Area:Kit", group: "area" },
  ],
};
const DRAFT = {
  title: "Epic: tracker",
  body: "Why.",
  type: "Feature",
  labels: ["Priority:P2", "Area:Kit"],
  items: [
    { key: "a", title: "First", body: "Do a.", size: "S" },
    { key: "b", title: "Second", body: "Do b.", size: "Size:L", type: "Task", dependsOn: ["a", 7] },
  ],
};
const ID = "ep-1";

// A fake gh over an in-memory repository. `crash(call)` returns true once to make that write throw AFTER it took effect.
function fakeRepo({ crash = () => false, dropRelations = false, refuseDuplicate = false, failReadbackOf = 0 } = {}) {
  let graphqlCalls = 0;
  const issues = [];
  const relations = new Set();
  const calls = [];
  const parents = new Map();
  const store = (p) => {
    const n = 100 + issues.length;
    issues.push({ number: n, id: 9000 + n, html_url: `https://github.com/acme/app/issues/${n}`, title: p.title, body: p.body, labels: p.labels, type: p.type ?? null });
    return issues.at(-1);
  };
  const byNum = (n) => issues.find((i) => i.number === Number(n));
  let crashed = false;
  const gh = (args, input) => {
    const a = args.join(" ");
    calls.push({ a, input });
    const after = () => {
      if (!crashed && crash(a)) {
        crashed = true;
        throw new Error("gh api failed (exit unknown): timeout");
      }
    };
    if (a.startsWith("api user")) return "maintainer";
    if (args[1] === "graphql") {
      graphqlCalls += 1;
      if (failReadbackOf === graphqlCalls) throw new Error("gh api failed (exit unknown): timeout");
      const i = byNum(args.find((x) => x.startsWith("number=")).slice(7));
      return JSON.stringify({ data: { repository: { issue: { number: i.number, url: i.html_url, title: i.title, state: "OPEN", body: i.body, issueType: i.type ? { name: i.type } : null, labels: { nodes: i.labels.map((name) => ({ name })) }, milestone: null, parent: parents.has(i.number) ? { number: parents.get(i.number) } : null, projectItems: { nodes: [] } } } } });
    }
    if (args[0] === "api" && String(args[1]).includes("/issues?")) return JSON.stringify([issues.map((i) => ({ ...i, parent: parents.get(i.number), labels: i.labels.map((name) => ({ name })) }))]);
    if (args[1]?.endsWith("/dependencies/blocked_by?per_page=100")) {
      const prefix = args[1].split("?")[0];
      const targets = [...issues, { number: 7, id: 9007 }];
      return JSON.stringify([targets.filter((i) => relations.has(`api -X POST ${prefix} -F issue_id=${i.id}`))]);
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3] === "repos/acme/app/issues") {
      const f = (k) => args.flatMap((x, j) => (x === "-f" && args[j + 1].startsWith(`${k}=`) ? [args[j + 1].slice(k.length + 1)] : []));
      const i = input !== undefined ? store(JSON.parse(input)) : store({ title: f("title")[0], body: f("body")[0], labels: f("labels[]") });
      after();
      return JSON.stringify({ number: i.number, id: i.id, html_url: i.html_url });
    }
    const sub = /^api -X POST repos\/acme\/app\/issues\/(\d+)\/sub_issues -F sub_issue_id=(\d+)$/.exec(a);
    if (sub) {
      if (dropRelations) throw new Error("HTTP 403: no sub-issues");
      parents.set(issues.find((i) => i.id === Number(sub[2])).number, Number(sub[1]));
      return "{}";
    }
    if (/\/dependencies\/blocked_by /.test(a)) {
      if (relations.has(a) && refuseDuplicate) throw new Error("HTTP 422: relation already exists");
      relations.add(a);
      return "{}";
    }
    const patch = /^api -X PATCH repos\/acme\/app\/issues\/(\d+) -f (type|body)=([\s\S]*)$/.exec(a);
    if (patch) {
      if (patch[2] === "body") after(); // a body patch that stops did not reach GitHub
      byNum(patch[1])[patch[2]] = patch[3];
      return "{}";
    }
    const get = /^api repos\/acme\/app\/issues\/(\d+)$/.exec(a);
    if (get) return JSON.stringify({ id: byNum(get[1])?.id ?? 9000 + Number(get[1]), parent: parents.get(Number(get[1])) });
    throw new Error(`unexpected gh call: ${a}`);
  };
  return { gh, issues, calls, creates: () => calls.filter((c) => c.a.startsWith("api -X POST repos/acme/app/issues ") || c.a === "api -X POST repos/acme/app/issues --input -").length };
}
const run = (repo, draft = DRAFT, extra = {}) => fileRequest(draft, { gh: repo.gh, config: CONFIG, repo: "acme/app", requestId: ID, ...extra });

describe("request check: epic drafts", () => {
  it("accepts a valid epic draft with the largest size and normalizes items", () => {
    const r = checkRequest(DRAFT, CONFIG);
    assert.equal(r.ok, true, r.errors?.join("; "));
    assert.deepEqual(r.normalized.items.map((i) => [i.key, i.type, i.size, i.dependsOn]), [["a", "Feature", "Size:S", []], ["b", "Task", "Size:L", ["a", 7]]]);
    assert.match(formatCheck(r), /epic with 2 items: a, b/);
  });

  const bad = (name, mutate, pattern, config = CONFIG) =>
    it(`refuses ${name}`, () => {
      const draft = structuredClone(DRAFT);
      mutate(draft);
      const r = validateEpicDraft(draft, config);
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => pattern.test(e)), r.errors.join("; "));
    });
  bad("a duplicate key", (d) => { d.items[1].key = "a"; d.items[1].dependsOn = []; }, /duplicate key "a"/);
  bad("an invalid key", (d) => { d.items[0].key = "a b"; }, /key must use letters/);
  bad("a dependsOn on a later key", (d) => { d.items[0].dependsOn = ["b"]; }, /dependsOn "b"/);
  bad("a dependsOn on an unknown key", (d) => { d.items[0].dependsOn = ["zz"]; }, /dependsOn "zz"/);
  bad("an unknown size", (d) => { d.items[0].size = "XL"; }, /unknown size "XL"/);
  bad("an unknown type", (d) => { d.items[0].type = "Epic"; }, /unknown native type "Epic"/);
  bad("a catalog without the Epic label", () => {}, /Epic label is not in the label catalog/, { ...CONFIG, labels: CONFIG.labels.filter((l) => l.name !== "Epic") });
  bad("an empty item list", (d) => { d.items = []; }, /items must be a non-empty list/);

  for (const [name, mutate] of [
    ["epic: true", (it) => { it.epic = true; }],
    ["the Epic label", (it) => { it.labels = ["Epic"]; }],
    ["nested items", (it) => { it.items = [{ key: "x", title: "X", body: "" }]; }],
  ]) {
    it(`refuses an item with ${name} in check and in file, and creates nothing`, () => {
      const draft = structuredClone(DRAFT);
      mutate(draft.items[0]);
      const c = checkRequest(draft, CONFIG);
      assert.equal(c.ok, false);
      assert.ok(c.errors.some((e) => /epics do not nest/.test(e)));
      const repo = fakeRepo();
      const r = run(repo, draft);
      assert.equal(r.ok, false);
      assert.equal(r.stage, "validate");
      assert.equal(repo.calls.length, 0);
    });
  }
});

describe("request file: epic drafts", () => {
  it("files the epic, then each item with every line and relation, and reads all back ok", () => {
    const repo = fakeRepo();
    const r = run(repo);
    assert.equal(r.ok, true, formatFile(r));
    const [epic, a, b] = repo.issues;
    assert.deepEqual(epic.labels, ["Triage", "Priority:P2", "Area:Kit", "Epic"]);
    assert.equal(epic.type, "Feature");
    assert.equal(markerOf(epic.body), ID, "the request marker stays on the last line");
    assert.deepEqual(filedChildren(epic.body), { a: 101, b: 102 });
    assert.match(epic.body, /## Children\n\n- \[ \] #101 First <!-- apm:child a -->\n- \[ \] #102 Second <!-- apm:child b -->\n\n<!-- apm:request ep-1 -->$/);
    assert.deepEqual(a.labels, ["Triage", "Size:S", "Priority:P2", "Area:Kit"]);
    assert.deepEqual(b.labels, ["Triage", "Size:L", "Priority:P2", "Area:Kit"]);
    assert.match(a.body, /^Do a\.\n\nPart of #100\.\n\n<!-- apm:request ep-1-a -->$/);
    assert.match(b.body, /Part of #100\.\n\nDepends on #101\n\nDepends on #7\n\n<!-- apm:request ep-1-b -->$/);
    assert.equal(markerOf(b.body), "ep-1-b");
    assert.equal(a.type, "Feature");
    assert.equal(b.type, "Task");
    const text = repo.calls.map((c) => c.a);
    assert.ok(text.includes("api -X POST repos/acme/app/issues/100/sub_issues -F sub_issue_id=9101"));
    assert.ok(text.includes("api -X POST repos/acme/app/issues/102/dependencies/blocked_by -F issue_id=9101"));
    assert.equal(r.items.length, 2);
    assert.ok(r.items.every((i) => i.created && i.ok));
  });

  it("refuses an epic draft with --upstream and writes nothing", () => {
    const repo = fakeRepo();
    const r = run(repo, DRAFT, { upstream: true });
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /--upstream/);
    assert.equal(repo.calls.length, 0);
  });

  it("fills the repository only in the API path, never in an item body", () => {
    const repo = fakeRepo();
    const draft = structuredClone(DRAFT);
    draft.items[0].body = "Path form: repos/{owner}/{repo}/issues";
    const r = run(repo, draft);
    assert.equal(r.ok, true, formatFile(r));
    assert.match(repo.issues[1].body, /^Path form: repos\/\{owner\}\/\{repo\}\/issues/);
  });

  it("a rerun after a full run files nothing twice and writes nothing", () => {
    const repo = fakeRepo();
    run(repo);
    const before = repo.calls.length;
    const again = run(repo);
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(again.created, false);
    assert.equal(repo.issues.length, 3);
    assert.equal(repo.calls.slice(before).some((c) => /-X (POST|PATCH)/.test(c.a)), false);
  });

  it("repairs missing links on a recorded child once, even when two keys share it", () => {
    const parent = { body: "- [ ] #20 K <!-- apm:child a -->" };
    const child = { number: 20, id: 9020, title: "K", body: "Part of #9." };
    const writes = [];
    const blocked = [];
    const gh = {
      json: (_, path) => path.includes("blocked_by") ? [blocked] : path.endsWith("/20") ? child : { id: 9007 },
      gh: (...args) => {
        writes.push(args);
        if (args[3].endsWith("sub_issues")) child.parent = 9;
        if (args[3].endsWith("blocked_by")) blocked.push({ number: 7 });
        if (args.includes("PATCH")) parent.body = args.at(-1).slice(5);
      },
    };
    const children = ["a", "b"].map((key) => ({ key, title: "K", dependsOn: [7] }));
    const file = () => fileChildren(gh, CONFIG, parent, 9, children, "Ready", { openIssues: [child] });
    assert.deepEqual(file(), [{ key: "b", issue: 20, state: "Ready", reused: true }]);
    assert.deepEqual(file(), []);
    assert.equal(writes.length, 3);
    assert.deepEqual(filedChildren(parent.body), { a: 20, b: 20 });
  });

  it("a stop before an item is created: the rerun files the missing items only", () => {
    // The epic create reaches GitHub, then the first item create throws before it is stored.
    const repo = fakeRepo({ crash: (a) => a.includes("title=First") });
    const first = run(repo);
    assert.equal(first.ok, false);
    assert.equal(first.uncertain, true);
    assert.match(first.retry, /--request-id ep-1/);
    // The crash hook fires after the write, so the first item exists without a checklist line.
    const again = run(repo);
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(repo.issues.length, 3);
    assert.deepEqual(filedChildren(repo.issues[0].body), { a: 101, b: 102 });
  });

  it("a stop between an item create and the epic body patch: the rerun finds the item by its marker", () => {
    const repo = fakeRepo({ crash: (a) => a.startsWith("api -X PATCH repos/acme/app/issues/100 -f body=") });
    const first = run(repo);
    assert.equal(first.ok, false);
    assert.equal(repo.issues.length, 2, "the first item exists, the checklist does not list it");
    assert.deepEqual(filedChildren(repo.issues[0].body), {});
    const again = run(repo);
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(repo.issues.length, 3, "no second copy of the first item");
    assert.deepEqual(filedChildren(repo.issues[0].body), { a: 101, b: 102 });
    assert.equal(markerOf(repo.issues[0].body), ID);
  });

  it("a reused item that has a dependency, was linked and moved to Ready is found, not created, and not a difference", () => {
    // Item b is created and linked, then the epic body patch that lists it stops. GitHub refuses a duplicate relation.
    const repo = fakeRepo({ refuseDuplicate: true, crash: (a) => a.startsWith("api -X PATCH repos/acme/app/issues/100 -f body=") && a.includes("#102") });
    const first = run(repo);
    assert.equal(first.ok, false);
    assert.equal(repo.issues.length, 3);
    repo.issues[2].labels = repo.issues[2].labels.map((l) => (l === "Triage" ? "Ready" : l));
    const again = run(repo);
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(repo.issues.length, 3, "no second copy of item b");
    assert.equal(repo.calls.filter((c) => c.a.includes("POST") && c.a.includes("blocked_by")).length, 2);
    const b = again.items.find((i) => i.key === "b");
    assert.equal(b.created, false);
    assert.match(b.note, /already in state Ready/);
    assert.match(formatFile(again), /item b #102: found by marker/);
    assert.deepEqual(filedChildren(repo.issues[0].body), { a: 101, b: 102 });
  });

  it("the read-back reports an epic and an item difference with recovery commands, and is not ok", () => {
    const repo = fakeRepo({ dropRelations: true });
    const r = run(repo);
    assert.equal(r.ok, false);
    // Item a is not a sub-issue of the epic: a parent difference with a command.
    const a = r.items.find((i) => i.key === "a");
    assert.deepEqual(a.differences.map((d) => d.field), ["parent"]);
    assert.match(a.recovery[0], /^gh api -X POST repos\/acme\/app\/issues\/100\/sub_issues -F sub_issue_id=\$\(gh api repos\/acme\/app\/issues\/101 --jq \.id\)$/);
    assert.match(formatFile(r), /item a #101: created[\s\S]*- parent: requested #100, observed none[\s\S]*recover: gh api -X POST/);
    // The epic lost its Epic label and an item its size label: label differences with add commands.
    repo.issues[0].labels = repo.issues[0].labels.filter((l) => l !== "Epic");
    repo.issues[2].labels = repo.issues[2].labels.filter((l) => l !== "Size:L");
    repo.issues[2].type = null;
    const again = run(repo);
    assert.equal(again.ok, false);
    assert.deepEqual(again.epic.differences.map((d) => d.field), ["label"]);
    assert.equal(again.epic.recovery[0], "gh api -X POST repos/acme/app/issues/100/labels -f 'labels[]=Epic'");
    const b = again.items.find((i) => i.key === "b");
    assert.deepEqual(b.differences.map((d) => d.field), ["type", "parent", "label"]);
    assert.ok(b.recovery.includes("gh api -X PATCH repos/acme/app/issues/102 -f type=Task"));
    assert.ok(b.recovery.includes("gh api -X POST repos/acme/app/issues/102/labels -f 'labels[]=Size:L'"));
  });
});

describe("epic items with a mode", () => {
  const MODE_CONFIG = { ...CONFIG, labels: [...CONFIG.labels, { name: "Explore", group: "mode" }, { name: "Design", group: "mode" }, { name: "Manual", group: "mode" }] };
  const withModes = () => {
    const d = structuredClone(DRAFT);
    d.items[0].mode = "explore";
    d.items[1].mode = "Design";
    return d;
  };
  const runModes = (repo, draft = withModes()) => fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: ID });

  it("normalizes each item mode with the catalog spelling and refuses Epic, Manual and unknown modes", () => {
    const ok = checkRequest(withModes(), MODE_CONFIG);
    assert.equal(ok.ok, true, ok.errors?.join("; "));
    assert.deepEqual(ok.normalized.items.map((i) => i.mode), ["Explore", "Design"]);
    for (const bad of ["Epic", "Manual", "Rush"]) {
      const d = withModes();
      d.items[0].mode = bad;
      const r = validateEpicDraft(d, MODE_CONFIG);
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => e.includes(`item 1 (a): unknown mode "${bad}"`) && e.includes("allowed: Explore, Design")), r.errors.join("; "));
    }
  });

  it("refuses a mode on the epic itself before any write", () => {
    const d = withModes();
    d.mode = "Design";
    const r = validateEpicDraft(d, MODE_CONFIG);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /the epic takes no mode/.test(e)));
    const repo = fakeRepo();
    const filed = runModes(repo, d);
    assert.equal(filed.stage, "validate");
    assert.equal(repo.calls.length, 0);
  });

  it("creates the epic with Epic only and each item with its own size and mode", () => {
    const repo = fakeRepo();
    const r = runModes(repo);
    assert.equal(r.ok, true, formatFile(r));
    const [epic, a, b] = repo.issues;
    assert.deepEqual(epic.labels, ["Triage", "Priority:P2", "Area:Kit", "Epic"]);
    assert.deepEqual(a.labels, ["Triage", "Size:S", "Explore", "Priority:P2", "Area:Kit"]);
    assert.deepEqual(b.labels, ["Triage", "Size:L", "Design", "Priority:P2", "Area:Kit"]);
  });

  it("reports a missing size and a missing mode as two differences with a recover command each", () => {
    const repo = fakeRepo();
    runModes(repo);
    repo.issues[1].labels = repo.issues[1].labels.filter((l) => l !== "Size:S" && l !== "Explore");
    const again = runModes(repo);
    assert.equal(again.ok, false);
    const a = again.items.find((i) => i.key === "a");
    assert.deepEqual(a.differences.map((d) => [d.field, d.requested]), [["label", "Size:S"], ["label", "Explore"]]);
    assert.ok(a.recovery.includes("gh api -X POST repos/acme/app/issues/101/labels -f 'labels[]=Size:S'"));
    assert.ok(a.recovery.includes("gh api -X POST repos/acme/app/issues/101/labels -f 'labels[]=Explore'"));
  });

  it("a failed readback of an item with a mode retries with request file, not request verify", () => {
    // The 2nd readback is item a (the epic is read first); a has a mode, so its retry must reread the mode label.
    const repo = fakeRepo({ failReadbackOf: 2 });
    const r = runModes(repo);
    assert.equal(r.ok, false);
    const a = r.items.find((i) => i.key === "a");
    assert.match(a.retry, /^run the same command again with --request-id ep-1;/);
    assert.doesNotMatch(a.retry, /request verify/);
    assert.equal(r.items.find((i) => i.key === "b").retry, undefined);
  });

  it("a retry after a partial filing reuses the items and sends each mode label once", () => {
    const repo = fakeRepo({ crash: (a) => a.includes("title=Second") });
    const first = runModes(repo);
    assert.equal(first.ok, false);
    const again = runModes(repo);
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(repo.issues.length, 3);
    const created = repo.calls.filter((c) => c.a.startsWith("api -X POST repos/acme/app/issues -f"));
    assert.equal(created.filter((c) => c.a.includes("labels[]=Explore")).length, 1);
    assert.equal(created.filter((c) => c.a.includes("labels[]=Design")).length, 1);
  });
});

describe("children: the trailer and existing options", () => {
  const calls = [];
  const g = {
    json: (...a) => {
      calls.push(a.join(" "));
      return a.includes("POST") ? { number: 50 + calls.length, id: 1 } : { id: 2 };
    },
    gh: (...a) => {
      calls.push(a.join(" "));
      return "";
    },
  };
  it("keeps the trailer last and reuses an existing issue instead of creating one", () => {
    const patches = [];
    const gg = { ...g, gh: (...a) => { if (a.includes("PATCH") && a.some((x) => String(x).startsWith("body="))) patches.push(a.at(-1)); } };
    const out = fileChildren(gg, CONFIG, { labels: ["Priority:P1"], body: "Intro\n\n<!-- apm:request x -->" }, 9, [{ key: "k", title: "K", body: "b", dependsOn: [] }], "Triage", { trailer: "<!-- apm:request x -->", existing: () => 77 });
    assert.deepEqual(out.map((o) => o.issue), [77]);
    assert.equal(patches.length, 1);
    assert.equal(patches[0], "body=Intro\n\n## Children\n\n- [ ] #77 K <!-- apm:child k -->\n\n<!-- apm:request x -->");
  });

  it("prefers direct children and preserves a sibling's native parent within the epic", () => {
    const parent = { number: 9, body: "Part of #1." };
    const epic = { number: 1, labels: ["Epic"], body: "- [ ] #8 Other <!-- apm:child A -->" };
    const item = { number: 8, body: "- [ ] #12 Shared <!-- apm:child B -->" };
    const issues = [epic, item, { number: 12, title: "Shared", parent: 8, blockedBy: [20] },
      { number: 20, title: "K", parent: 8 }, { number: 23, title: "[codex] k", body: "Part of #9." },
      { number: 22, id: 9022, title: "K", parent_issue_url: "issues/9" }, { number: 3, title: "K", parent: 9, state: "closed" },
      { number: 4, title: "K", parent: 9, pull_request: {} }, { number: 5, title: "K", body: "See Part of #9." },
      { number: 6, title: "K", parent: 2 }, { number: 2, labels: ["Epic"] }];
    const writes = [];
    const gh = {
      gh: (...args) => writes.push(args),
      json: (_, path) => path.includes("blocked_by") ? [[{ number: 20 }]] : issues.find((i) => path.endsWith(`/${i.number}`)),
    };
    const children = [{ key: "a", title: "K", dependsOn: [] }, { key: "b", title: "Shared", dependsOn: ["a", 20, 12] }];
    const result = fileChildren(gh, CONFIG, parent, 9, children, "Ready", { openIssues: issues });
    assert.deepEqual(result.map((c) => [c.issue, c.reused]), [[22, true], [12, true]]);
    assert.equal(writes.filter((a) => a.includes("POST")).length, 1);
  });

  it("without the options a child body and the parent body are as before", () => {
    const made = [];
    const gg = { openIssues: () => [], json: (...a) => { made.push(a); return { number: 5, id: 1 }; }, gh: () => "" };
    fileChildren(gg, CONFIG, { labels: ["Priority:P1"], body: "Parent" }, 9, [{ key: "k", title: "K", body: "b", dependsOn: [] }], "Ready");
    assert.ok(made[0].includes("body=b\n\nPart of #9."));
  });
});

describe("the epic example of the apm-request skill", () => {
  const text = fs.readFileSync(new URL("../skills/apm-request/references/examples.md", import.meta.url), "utf8");
  const section = text.split(/^## Case: /m).find((s) => s.startsWith("epic"));
  const draft = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(section)[1]);
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/request-examples/cases.json", import.meta.url), "utf8"));

  it("files the epic and both items, reads them back with no difference, and a rerun files nothing", () => {
    const repo = fakeRepo();
    const r = fileRequest(draft, { gh: repo.gh, config: fixture.config, repo: "acme/app", requestId: "example-epic" });
    assert.equal(r.ok, fixture.cases.epic.file.ok, formatFile(r));
    assert.equal(repo.issues.length, 3);
    assert.deepEqual(repo.issues[1].labels, ["Triage", "Size:M", "Priority:P2", "Area:Board"]);
    assert.match(repo.issues[2].body, /Depends on #101/);
    assert.equal(fileRequest(draft, { gh: repo.gh, config: fixture.config, repo: "acme/app", requestId: "example-epic" }).ok, true);
    assert.equal(repo.issues.length, 3);
  });
});

describe("duplicate open-issue checks for epic drafts", () => {
  it("checkRequest and fileRequest warn on matching epic and item titles by default, fail under error, skip under off, and exclude own markers on retry", () => {
    const openIssues = [
      { number: 20, title: "[codex] Epic: tracker", state: "open" },
      { number: 21, title: "  second  ", state: "open" },
    ];
    const warnCheck = checkRequest(DRAFT, CONFIG, { openIssues });
    assert.equal(warnCheck.ok, true);
    assert.deepEqual(warnCheck.warnings, [
      "open issue with the same normalized title: #20 [codex] Epic: tracker",
      "item b: open issue with the same normalized title: #21 second",
    ]);
    assert.match(formatCheck(warnCheck), /warning: item b: open issue with the same normalized title: #21 second/);

    const strictCfg = { ...CONFIG, intake: { ...CONFIG.intake, duplicateTitle: "error" } };
    const errCheck = checkRequest(DRAFT, strictCfg, { openIssues });
    assert.equal(errCheck.ok, false);
    assert.equal(errCheck.errors.length, 2);

    // fileRequest under warn: files epic + items and includes warnings.
    const warnRepo = fakeRepo();
    warnRepo.issues.push({ number: 21, id: 9021, html_url: "https://github.com/acme/app/issues/21", title: "Second", body: "Other", labels: ["Triage"], type: "Task" });
    const warnFile = fileRequest(DRAFT, { gh: warnRepo.gh, config: CONFIG, repo: "acme/app", requestId: "ep-dup-w" });
    assert.equal(warnFile.ok, true, formatFile(warnFile));
    assert.deepEqual(warnFile.warnings, ["item b: open issue with the same normalized title: #21 Second"]);
    assert.match(formatFile(warnFile), /^warning: item b: open issue with the same normalized title: #21 Second$/m);

    // fileRequest under error: fails before any GitHub write.
    const errRepo = fakeRepo();
    errRepo.issues.push({ number: 21, id: 9021, html_url: "https://github.com/acme/app/issues/21", title: "Second", body: "Other", labels: ["Triage"], type: "Task" });
    const errFile = fileRequest(DRAFT, { gh: errRepo.gh, config: strictCfg, repo: "acme/app", requestId: "ep-dup-e" });
    assert.equal(errFile.ok, false);
    assert.equal(errFile.stage, "validate");
    assert.equal(errRepo.creates(), 0);

    // With intake checks off, only the shared filer reads open issues.
    const offCfg = { ...CONFIG, intake: { ...CONFIG.intake, duplicateTitle: "off" } };
    const offRepo = fakeRepo();
    offRepo.issues.push({ number: 21, id: 9021, html_url: "https://github.com/acme/app/issues/21", title: "Second", body: "Other", labels: ["Triage"], type: "Task" });
    const offFile = fileRequest(DRAFT, { gh: offRepo.gh, config: offCfg, repo: "acme/app", requestId: "ep-dup-o" });
    assert.equal(offFile.ok, true, formatFile(offFile));
    assert.equal(offFile.warnings, undefined);
    assert.equal(offRepo.calls.filter((c) => c.a.includes("state=open")).length, 1);
    assert.equal(offRepo.issues.length, 4);

    // Retrying an already-filed epic with the same --request-id under error mode does not fail against its own epic or items.
    const retryRepo = fakeRepo();
    const first = fileRequest(DRAFT, { gh: retryRepo.gh, config: strictCfg, repo: "acme/app", requestId: "ep-dup-retry" });
    assert.equal(first.ok, true, formatFile(first));
    const again = fileRequest(DRAFT, { gh: retryRepo.gh, config: strictCfg, repo: "acme/app", requestId: "ep-dup-retry" });
    assert.equal(again.ok, true, formatFile(again));
    assert.equal(again.warnings, undefined);
    assert.equal(retryRepo.issues.length, 3);

    // Retrying an epic whose two items share a title after a partial create excludes all own markers so error mode lets the retry finish.
    const sameTitleDraft = {
      ...DRAFT,
      items: [
        { key: "a", title: "Fix login", body: "Part 1.", size: "S" },
        { key: "b", title: "Fix login", body: "Part 2.", size: "S" },
      ],
    };
    const partialRepo = fakeRepo({ crash: (a) => a.includes("title=Fix login") });
    const partial = fileRequest(sameTitleDraft, { gh: partialRepo.gh, config: strictCfg, repo: "acme/app", requestId: "ep-same-title" });
    assert.equal(partial.ok, false);
    assert.equal(partialRepo.issues.length, 2, "epic and first item were created before crash");
    const resumed = fileRequest(sameTitleDraft, { gh: partialRepo.gh, config: strictCfg, repo: "acme/app", requestId: "ep-same-title" });
    assert.equal(resumed.ok, true, formatFile(resumed));
    assert.equal(resumed.warnings, undefined);
    assert.equal(partialRepo.issues.length, 2);
    assert.deepEqual(filedChildren(partialRepo.issues[0].body), { a: 101, b: 101 });
  });
});
