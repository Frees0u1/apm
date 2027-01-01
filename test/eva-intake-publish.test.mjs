// The live intake publisher (workflow/spec/report.md, "Intake command"): the body markers, the REST lookup by key and the create call.
// A fake gh runner only: no network, no process and no real gh.
import assert from "node:assert/strict";
import test from "node:test";
import { issueDraft } from "../scripts/eva/experiments/intake-journal.mjs";
import { MAX_PAGES, ORIGIN_MARKER, createLivePublisher, keyMarker, liveBody } from "../scripts/eva/experiments/intake-publish.mjs";
import { fakeGh } from "./eva-intake-gh-helper.mjs";

const SLUG = "acme/gadgets";
const LABELS = { priority: "Priority:P3", triage: "Triage" };
const draft = (key = "k1") => issueDraft({ key, fingerprint: `f-${key}`, detector: "doc-links", class: "missing-local-target" });

test("AC-3: the body keeps the regression-test criterion and adds the key marker and the Eva origin marker", () => {
  const body = liveBody(draft("k1"));
  assert.match(body, /A regression test fails before the fix and passes after it\./);
  assert.ok(body.includes(keyMarker("k1")));
  assert.ok(body.includes(ORIGIN_MARKER));
  for (const bad of ["", "a-->b", "a\nb", 5]) assert.throws(() => keyMarker(bad), /cannot go into a marker/, String(bad));
});

test("AC-3: create runs gh issue create with the P3 and Triage labels, sends the marked body on stdin and reads the number from the URL", async () => {
  const gh = fakeGh();
  const pub = createLivePublisher({ slug: SLUG, run: gh.run, labels: LABELS });
  assert.deepEqual(await pub.create(draft("k1")), { issue: 1000 });
  const { args, input } = gh.calls[0];
  assert.deepEqual(args.slice(0, 4), ["issue", "create", "--repo", SLUG]);
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--label"), ["Priority:P3", "Triage"]);
  assert.ok(args.includes("--body-file") && args[args.indexOf("--body-file") + 1] === "-");
  assert.equal(input, liveBody(draft("k1")));
});

test("AC-3: create rejects on a non-zero exit and on output with no issue URL", async () => {
  const pub = (run) => createLivePublisher({ slug: SLUG, run, labels: LABELS });
  await assert.rejects(pub(async () => { throw new Error("gh exit 1"); }).create(draft()), /gh exit 1/);
  await assert.rejects(pub(async () => "created\n").create(draft()), /no issue URL/);
});

test("the publisher needs a slug and both label names", () => {
  assert.throws(() => createLivePublisher({ slug: "nope", run: async () => "", labels: LABELS }), /slug/);
  assert.throws(() => createLivePublisher({ slug: SLUG, run: async () => "", labels: { priority: "Priority:P3" } }), /label names/);
});

test("AC-2: findByKey finds the key in an open and in a closed issue through the REST list, and gives null when none holds it", async () => {
  const gh = fakeGh({ issues: [{ number: 9, body: `x ${keyMarker("closed-one")}`, state: "closed" }, { number: 8, body: `x ${keyMarker("open-one")}`, state: "open" }, { number: 7, body: "plain" }] });
  const pub = createLivePublisher({ slug: SLUG, run: gh.run, labels: LABELS });
  assert.deepEqual(await pub.findByKey("closed-one"), { issue: 9 });
  assert.deepEqual(await pub.findByKey("open-one"), { issue: 8 });
  assert.equal(await pub.findByKey("other"), null);
  const url = gh.calls[0].args[1];
  assert.match(url, /^repos\/acme\/gadgets\/issues\?state=all&sort=created&direction=desc&per_page=100&page=1$/);
  assert.ok(gh.calls.every((c) => c.args[0] === "api"), "no search and no create");
});

test("AC-2: a key of another proposal that only starts the same text is not a match", async () => {
  const gh = fakeGh({ issues: [{ number: 5, body: keyMarker("k10") }] });
  const pub = createLivePublisher({ slug: SLUG, run: gh.run, labels: LABELS });
  assert.equal(await pub.findByKey("k1"), null);
});

test("AC-2: findByKey skips a pull request that holds the marker", async () => {
  const gh = fakeGh({ issues: [{ number: 5, body: keyMarker("k1"), pull_request: { url: "x" } }] });
  const pub = createLivePublisher({ slug: SLUG, run: gh.run, labels: LABELS });
  assert.equal(await pub.findByKey("k1"), null);
});

test("AC-2: findByKey sends since, follows the pages and stops at the page with the key", async () => {
  const filler = Array.from({ length: 250 }, (_, i) => ({ number: 5000 - i, body: "plain" }));
  filler[150] = { number: 77, body: keyMarker("k1") };
  const gh = fakeGh({ issues: filler });
  const pub = createLivePublisher({ slug: SLUG, run: gh.run, labels: LABELS });
  assert.deepEqual(await pub.findByKey("k1", { since: "2027-01-10T11:00:00.000Z" }), { issue: 77 });
  assert.equal(gh.calls.length, 2, "page 2 holds it, so page 3 is not read");
  assert.ok(gh.calls.every((c) => c.args[1].includes("since=2027-01-10T11%3A00%3A00.000Z")));
});

test("AC-2: findByKey throws at the page limit with no answer, on an unreadable list and on a failed gh call", async () => {
  const full = fakeGh({ issues: Array.from({ length: MAX_PAGES * 100 + 5 }, (_, i) => ({ number: i + 1, body: "plain" })) });
  await assert.rejects(createLivePublisher({ slug: SLUG, run: full.run, labels: LABELS }).findByKey("k1"), /uncertain/);
  assert.equal(full.calls.length, MAX_PAGES);
  const pub = (run) => createLivePublisher({ slug: SLUG, run, labels: LABELS });
  await assert.rejects(pub(async () => "not json").findByKey("k1"), /unreadable/);
  await assert.rejects(pub(async () => "{}").findByKey("k1"), /unreadable/);
  await assert.rejects(pub(async () => { throw new Error("gh exit 4"); }).findByKey("k1"), /gh exit 4/);
});
