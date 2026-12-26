// Every view and control of the board client is named in the feature map (scripts/feature-map/map.mjs), and the doc
// docs/board-feature-map.md is the map as rendered. A client change that adds, removes or renames a site fails here
// until the map is updated.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FEATURES, PROPOSED } from "../scripts/feature-map/map.mjs";
import { renderMap } from "../scripts/feature-map/render.mjs";
import { matchOf, scanClient } from "../scripts/feature-map/scan.mjs";

const root = join(import.meta.dirname, "..");
const key = (file, component, kind, match) => `${file} ${component} ${kind}: ${match}`;
const FIX = "Name it in scripts/feature-map/map.mjs (and give the site an accessible name), then run `node scripts/feature-map/render.mjs`.";

// Sites per key in the client, and per key in the map, as Maps of key -> count.
function tally(items, count) {
  const m = new Map();
  for (const it of items) m.set(it.k, (m.get(it.k) ?? 0) + count(it));
  return m;
}
const found = tally(scanClient(root).map((s) => ({ ...s, k: key(s.file, s.component, s.kind, s.match) })), () => 1);
const mapped = tally(FEATURES.map((f) => ({ ...f, k: key(f.file, f.component, f.kind, f.match) })), (f) => f.count);

test("every client view and control is in the feature map", () => {
  assert.ok(found.size > 0, "found no site in client/");
  const missing = [...found].filter(([k, n]) => (mapped.get(k) ?? 0) < n).map(([k, n]) => `${k} (${n} in the client, ${mapped.get(k) ?? 0} in the map)`);
  assert.deepEqual(missing, [], `client sites without a feature map entry:\n  ${missing.join("\n  ")}\n${FIX}`);
});

test("every feature map entry matches a client site", () => {
  const stale = [...mapped].filter(([k, n]) => (found.get(k) ?? 0) < n).map(([k, n]) => `${k} (${n} in the map, ${found.get(k) ?? 0} in the client)`);
  assert.deepEqual(stale, [], `feature map entries without a client site:\n  ${stale.join("\n  ")}\nRemove or update them in scripts/feature-map/map.mjs, then run \`node scripts/feature-map/render.mjs\`.`);
});

test("a prop inside another prop's value does not name the tag (a Sheet footer's button)", () => {
  assert.equal(matchOf(' title="Save" footer={<Btn label="Cancel" a11y="Cancel" />} open'), "Save");
  assert.equal(matchOf(' footer={<Btn label="Cancel" />} title={`Save ${n}`}'), "Save ");
});

test("feature names are unique", () => {
  const seen = new Set();
  for (const f of FEATURES) {
    assert.ok(!seen.has(f.name), `duplicate feature name: ${f.name}`);
    seen.add(f.name);
  }
});

test("a proposed name is unique and is not a live feature name", () => {
  const live = new Set(FEATURES.map((f) => f.name));
  const seen = new Set();
  for (const name of PROPOSED.flatMap((p) => p.names)) {
    assert.ok(!seen.has(name), `duplicate proposed name: ${name}`);
    assert.ok(!live.has(name), `${name} is live and proposed: remove it from PROPOSED in scripts/feature-map/map.mjs`);
    seen.add(name);
  }
});

test("docs/board-feature-map.md is the rendered map", () => {
  const doc = readFileSync(join(root, "docs", "board-feature-map.md"), "utf8");
  assert.equal(doc, renderMap(), "docs/board-feature-map.md is out of date; run `node scripts/feature-map/render.mjs`");
});
