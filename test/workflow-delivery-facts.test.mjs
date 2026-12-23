import assert from "node:assert/strict";
import test from "node:test";
import { deliveryFacts, originOf } from "../workflow/lib/engine/delivery-facts.mjs";

const config = {
  labels: [
    { name: "Size:S", group: "size" },
    { name: "Size:M", group: "size" },
    { name: "Area:Kit", group: "area" },
    { name: "Area:Board", group: "area" },
  ],
};
const issue = (extra = {}) => ({ user: { type: "User", login: "alice" }, title: "Fix the thing", body: "text", labels: [], ...extra });

test("origin: a person's issue with no agent signal is human", () => {
  assert.equal(originOf(issue()), "human");
});

test("origin: a bot author, the request marker or a provider-id title prefix is generated", () => {
  assert.equal(originOf(issue({ user: { type: "Bot", login: "apm-bot" } })), "generated");
  assert.equal(originOf(issue({ body: "text\n\n<!-- apm:request abc-123 -->" })), "generated", "a maintainer author with the marker");
  assert.equal(originOf(issue({ title: "[claude] Fix the thing" })), "generated");
});

test("origin: [WIP] is no agent signal, and no facts give unknown", () => {
  assert.equal(originOf(issue({ title: "[WIP] Fix the thing" })), "human");
  assert.equal(originOf(null), "unknown");
  assert.equal(originOf({ title: "x" }), "unknown");
});

test("size and domain come from the label groups; a missing or repeated label is unknown", () => {
  const f = (labels) => deliveryFacts(issue({ labels: labels.map((name) => ({ name })) }), config);
  assert.deepEqual(f(["Size:M", "Area:Kit"]), { origin: "human", size: "M", domain: "Kit" });
  assert.deepEqual(f([]), { origin: "human", size: "unknown", domain: "unknown" });
  assert.equal(f(["Area:Kit", "Area:Board"]).domain, "unknown");
  assert.equal(f(["Ready"]).size, "unknown");
});

test("facts keep no free text", () => {
  const f = deliveryFacts(issue({ title: "[claude] secret title", body: "secret body" }), config);
  assert.deepEqual(Object.keys(f).sort(), ["domain", "origin", "size"]);
  assert.doesNotMatch(JSON.stringify(f), /secret|alice/);
});

test("no issue gives unknown for every field", () => {
  assert.deepEqual(deliveryFacts(null, config), { origin: "unknown", size: "unknown", domain: "unknown" });
});
