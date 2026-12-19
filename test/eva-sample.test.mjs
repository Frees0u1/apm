import assert from "node:assert/strict";
import test from "node:test";
import { SAMPLE_VERSION, parseSample, sampleId, serializeSample, validateSample } from "../scripts/eva/sample.mjs";

const OPTS = { home: "/Users/someone", hostname: "build-host-1" };
const SHA = "0123456789abcdef0123456789abcdef01234567";

function make(over = {}) {
  const rec = {
    v: "1.0",
    kind: "eva.sample",
    source: "snapshot",
    domain: "backend",
    size: "M",
    repository: "owner/name",
    detector: { id: "hotspot", version: "0.1.0" },
    class: "churn",
    target: { path: "workflow/lib/state.mjs", line: 12, symbol: "readState" },
    evidence: ["pr-2", "pr-1", "pr-2"],
    observation: { at: "2026-12-01T00:00:00Z", revision: SHA },
    input: { kind: "eva.snapshot", v: 1 },
    ...over,
  };
  if (!over.id) rec.id = sampleId(rec);
  return rec;
}
const errorsOf = (rec) => {
  const r = validateSample(rec, OPTS);
  assert.equal(r.ok, false);
  return r.errors.join("\n");
};

test("a valid sample passes, with sorted unique evidence and a UTC time", () => {
  const r = validateSample(make(), OPTS);
  assert.equal(r.ok, true);
  assert.deepEqual(r.sample.evidence, ["pr-1", "pr-2"]);
  assert.equal(r.sample.observation.at, "2026-12-01T00:00:00.000Z");
  assert.equal(SAMPLE_VERSION.major, 1);
});

test("unknown source, domain and size are kept as unknown", () => {
  const r = validateSample(make({ source: "unknown", domain: "unknown", size: "unknown" }), OPTS);
  assert.equal(r.ok, true);
  assert.equal(r.sample.domain, "unknown");
});

test("the id ignores time, revision and line; it changes with target or class", () => {
  const base = make();
  const later = make({ observation: { at: "2027-01-01T00:00:00Z", revision: "f".repeat(40) }, target: { path: "workflow/lib/state.mjs", line: 99, symbol: "readState" } });
  assert.equal(sampleId(base), sampleId(later));
  assert.notEqual(sampleId(base), sampleId(make({ target: { path: "workflow/lib/other.mjs", symbol: "readState" } })));
  assert.notEqual(sampleId(base), sampleId(make({ class: "complexity" })));
  assert.notEqual(sampleId(base), sampleId(make({ detector: { id: "other", version: "0.1.0" } })));
  assert.notEqual(sampleId(base), sampleId(make({ repository: "owner/other" })));
});

test("a wrong id is rejected", () => {
  assert.match(errorsOf(make({ id: "0".repeat(32) })), /id: mismatch/);
});

test("a token or a home path in a string is rejected", () => {
  assert.match(errorsOf(make({ detector: { id: "hotspot", version: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" } })), /private-content \(credential\)/);
  assert.match(errorsOf(make({ source: "/Users/someone/x" })), /private-content \(home path\)/);
  assert.match(errorsOf(make({ class: "build-host-1" })), /private-content \(local hostname\)/);
});

test("free text and unlisted fields are rejected", () => {
  assert.match(errorsOf({ ...make(), message: "this is a note" }), /message: unknown-field/);
  assert.match(errorsOf(make({ source: "a free text note" })), /source: bad-value/);
  assert.match(errorsOf(make({ evidence: ["see the long story"] })), /evidence\[0\]: bad-value/);
  assert.match(errorsOf(make({ detector: { id: "hotspot", version: "0.1.0", note: "x" } })), /detector.note: unknown-field/);
  assert.match(errorsOf(make({ domain: "marketing" })), /domain: bad-value/);
});

test("an unsafe target path is rejected", () => {
  for (const p of ["/etc/passwd", "~/x", "../x", "a/../x", "C:/x", "C:\\x", "https://x/y", "file:x", "a b"]) {
    assert.match(errorsOf(make({ target: { path: p } })), /target.path: unsafe-path/, p);
  }
});

test("a bad sha, repository or time is rejected", () => {
  assert.match(errorsOf(make({ observation: { at: "2026-12-01T00:00:00Z", revision: "nothex" } })), /observation.revision: bad-value/);
  assert.match(errorsOf(make({ repository: "no-slash" })), /repository: bad-value/);
  assert.match(errorsOf(make({ observation: { at: "yesterday", revision: SHA } })), /observation.at: bad-time/);
  assert.match(errorsOf(make({ observation: { at: "2026-12-01T00:00:00+02:00", revision: SHA } })), /observation.at: bad-time/);
});

test("a missing field is rejected", () => {
  const rec = make();
  delete rec.input;
  assert.match(errorsOf(rec), /input: missing/);
  assert.match(errorsOf("text"), /not-an-object/);
});

test("the sample version is independent of the input and detector versions", () => {
  const r = validateSample(make({ input: { kind: "eva.snapshot", v: 7 }, detector: { id: "hotspot", version: "9.9.9" } }), OPTS);
  assert.equal(r.ok, true);
  assert.equal(r.sample.v, "1.0");
  assert.equal(r.sample.input.v, 7);
});

test("serialize and parse round trip is stable and canonical", () => {
  const text = serializeSample(validateSample(make(), OPTS).sample);
  const again = serializeSample(parseSample(text, OPTS));
  assert.equal(again, text);
  assert.ok(text.indexOf('"class"') < text.indexOf('"detector"'));
  assert.ok(text.indexOf('"detector"') < text.indexOf('"v"'));
});

test("a later minor version keeps its extra fields", () => {
  const rec = make({ v: "1.3", rank: 4, tags: { area: "kit" } });
  const sample = parseSample(JSON.stringify(rec), OPTS);
  assert.equal(sample.rank, 4);
  assert.deepEqual(sample.tags, { area: "kit" });
  const text = serializeSample(sample);
  assert.equal(serializeSample(parseSample(text, OPTS)), text);
});

test("an extra field in the same minor version is rejected; a later minor field cannot hold text or secrets", () => {
  assert.match(errorsOf({ ...make(), rank: 1 }), /rank: unknown-field/);
  assert.match(errorsOf(make({ v: "1.1", note: "a free text note" })), /note: free-text/);
  assert.match(errorsOf(make({ v: "1.1", note: "/Users/someone/x" })), /private-content \(home path\)/);
});

test("a later minor version may add a field in detector, target, observation and input", () => {
  const rec = make({
    v: "1.2",
    detector: { id: "hotspot", version: "0.1.0", build: 7 },
    target: { path: "workflow/lib/state.mjs", column: 3 },
    observation: { at: "2026-12-01T00:00:00Z", revision: SHA, branch: "main" },
    input: { kind: "eva.snapshot", v: 1, window: "w1" },
  });
  const sample = parseSample(JSON.stringify(rec), OPTS);
  assert.equal(sample.detector.build, 7);
  assert.equal(sample.target.column, 3);
  assert.equal(sample.observation.branch, "main");
  assert.equal(sample.input.window, "w1");
  assert.equal(serializeSample(parseSample(serializeSample(sample), OPTS)), serializeSample(sample));
  // The same fields in a 1.0 record are rejected.
  assert.match(errorsOf({ ...rec, v: "1.0" }), /target.column: unknown-field/);
});

test("a later minor field value is an ID: prose, an absolute path, a relative path and a URL are rejected", () => {
  for (const value of ["这是一段说明", "a\u200Bb", "/srv/build/agent/x", "../../x", "https://host/x", "a_long_sentence_".repeat(8)]) {
    assert.match(errorsOf(make({ v: "1.1", note: value })), /note: free-text/, value);
  }
  assert.equal(validateSample(make({ v: "1.1", note: "tag_1.2" }), OPTS).ok, true);
});

test("a later minor value of domain or size is kept as unknown; the current minor rejects it", () => {
  const r = validateSample(make({ v: "1.1", domain: "mobile", size: "XL" }), OPTS);
  assert.equal(r.ok, true);
  assert.equal(r.sample.domain, "unknown");
  assert.equal(r.sample.size, "unknown");
  assert.match(errorsOf(make({ domain: "mobile" })), /domain: bad-value/);
  assert.match(errorsOf(make({ v: "1.1", domain: 5 })), /domain: bad-value/);
});

test("a target path must be canonical: one file has one path and one id", () => {
  for (const p of ["./a", "a//b", "a/./b", "a/b/", ".", "/"]) {
    assert.match(errorsOf(make({ target: { path: p } })), /target.path: unsafe-path/, p);
  }
  assert.equal(validateSample(make({ target: { path: "a/b.mjs" } }), OPTS).ok, true);
  assert.equal(validateSample(make({ target: { path: ".github/apm.yml" } }), OPTS).ok, true);
});

test("a __proto__ key in an unknown field is rejected, not dropped", () => {
  const text = JSON.stringify(make({ v: "1.1" })).replace(/^\{/, '{"__proto__":{"a":1},');
  assert.throws(() => parseSample(text, OPTS), /__proto__: bad-key/);
  const nested = JSON.stringify(make({ v: "1.1" })).replace(/^\{/, '{"extra":{"__proto__":1},');
  assert.throws(() => parseSample(nested, OPTS), /extra.__proto__: bad-key/);
});

test("an unknown major version and bad version strings are rejected", () => {
  assert.match(errorsOf(make({ v: "2.0" })), /v: unsupported-major \(2\)/);
  assert.match(errorsOf(make({ v: "0.9" })), /unsupported-major/);
  assert.match(errorsOf(make({ v: 1 })), /v: bad-version/);
  assert.match(errorsOf(make({ v: "1" })), /v: bad-version/);
});

test("parseSample throws on invalid text and invalid records", () => {
  assert.throws(() => parseSample("{nope", OPTS), /not-json/);
  assert.throws(() => parseSample(JSON.stringify({ ...make(), size: "XL" }), OPTS), /size: bad-value/);
});
