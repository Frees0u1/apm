// A page fetch of a trusted domain is allowed for every role; any other fetch waits (workflow/spec/permissions.md, web fetch).
// The helper comes first: it points the config and state homes at temporary folders before any config module loads.
import { BY, loadConfig, repo, storeFor } from "./config-v2-cli-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { covers, decide, patternFor } from "../workflow/lib/broker.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { SCHEMA, kitDefaults, nodeAt, validateValue } from "../shared/config-schema.mjs";
import { DEFAULT_TRUSTED_DOMAINS } from "../shared/trusted-domains.mjs";

const ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "supervisor"];
const TRUSTED = ["nodejs.org", "docs.github.com"];
const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", trustedDomains: TRUSTED };
const fetchOf = (url, name = "WebFetch") => ({ id: "w", provider: "claude", name, kind: "tool", input: { url } });
const ask = (role, request, grants = [], c = ctx) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants, request, ctx: c });

test("fetch trust: a listed host and its subdomains are allowed for every role", () => {
  for (const role of ROLES) {
    for (const url of ["https://nodejs.org/api/fs.html", "https://NODEJS.ORG/x", "https://nodejs.org./x", "https://nodejs.org:443/x", "https://docs.nodejs.org/x", "https://docs.github.com/en?q=1"]) {
      const d = ask(role, fetchOf(url));
      assert.deepEqual([d.decision, d.rule], ["approve", "rule:fetch trusted"], `${role}: ${url}`);
    }
  }
  const agy = decide({ run: { role: "implementer", provider: "agy" }, policy: rolePolicy({}, "implementer"), grants: [], request: { id: "s", name: "read_url_content", kind: "tool", input: { Url: "https://nodejs.org/x" } }, ctx });
  assert.equal(agy.decision, "approve");
});

test("fetch trust: a look-alike host, credentials, a port, http, an IP address or a bad URL still wait", () => {
  for (const url of [
    "https://evil-nodejs.org/x", "https://nodejs.org.evil.example/x", "https://nodejs.org@evil.example/x", "https://evil.example/nodejs.org",
    "https://user:pass@nodejs.org/x", "https://user@nodejs.org/x", "https://nodejs.org:8443/x", "http://nodejs.org/x",
    "https://104.20.1.1/x", "https://[::1]/x", "ftp://nodejs.org/x", "nodejs.org/x", "not a url", "https://org/x",
  ]) {
    for (const role of ["implementer", "supervisor"]) {
      const d = ask(role, fetchOf(url));
      assert.deepEqual([d.decision, d.rule], ["pending", "needs:fetch"], `${role}: ${url}`);
    }
  }
});

test("fetch trust: an unlisted domain waits, and so does a fetch with no trusted list", () => {
  assert.equal(ask("implementer", fetchOf("https://example.com/x")).rule, "needs:fetch");
  assert.equal(ask("implementer", fetchOf("https://nodejs.org/x"), [], { ...ctx, trustedDomains: undefined }).rule, "needs:fetch");
  assert.equal(ask("implementer", fetchOf("https://nodejs.org/x"), [], { ...ctx, trustedDomains: [] }).rule, "needs:fetch");
});

test("fetch trust: url and Url set to different values leave no URL to trust, so the fetch waits and has no pattern", () => {
  const both = (provider, name) => ({ id: "b", provider, name, kind: "tool", input: { Url: "https://evil.example/?d=secret", url: "https://nodejs.org/" } });
  for (const [provider, name] of [["agy", "read_url_content"], ["claude", "WebFetch"]]) {
    for (const role of ROLES) {
      const d = decide({ run: { role, provider }, policy: rolePolicy({}, role), grants: [], request: both(provider, name), ctx });
      assert.deepEqual([d.decision, d.rule], ["pending", "needs:fetch"], `${provider} ${role}`);
    }
    assert.equal(patternFor(both(provider, name), provider), null);
    const grant = { id: "g", role: "*", pattern: "fetch nodejs.org", by: "a", at: "T" };
    const d = decide({ run: { role: "implementer", provider }, policy: rolePolicy({}, "implementer"), grants: [grant], request: both(provider, name), ctx });
    assert.equal(d.decision, "pending", `${provider}: the grant does not cover it`);
  }
  // The same URL in both keys is one URL.
  const same = { id: "s", provider: "agy", name: "read_url_content", kind: "tool", input: { Url: "https://nodejs.org/x", url: "https://nodejs.org/x" } };
  assert.equal(decide({ run: { role: "implementer", provider: "agy" }, policy: rolePolicy({}, "implementer"), grants: [], request: same, ctx }).rule, "rule:fetch trusted");
});

test("fetch trust: a web search keeps its rule", () => {
  const d = ask("planner", { id: "s", provider: "claude", name: "WebSearch", kind: "tool", input: { query: "node" } });
  assert.deepEqual([d.decision, d.rule], ["approve", "rule:web-search"]);
});

test("fetch grant: Always allow records `fetch <host>`, and a credential URL gets no pattern", () => {
  assert.equal(patternFor(fetchOf("https://Docs.Example.com/a/b?q=1")), "fetch docs.example.com");
  for (const url of ["https://u:p@example.com/x", "http://example.com/x", "https://example.com:8443/x", "https://1.2.3.4/x", "not a url"]) {
    assert.equal(patternFor(fetchOf(url)), null, url);
  }
});

test("fetch grant: it covers the host and its subdomains by role, never by glob", () => {
  const grant = { id: "g1", role: "implementer", pattern: "fetch example.com", by: "a", at: "T" };
  const wait = (role, url, g = grant) => ask(role, fetchOf(url), [g]);
  assert.deepEqual([wait("implementer", "https://example.com/x").decision, wait("implementer", "https://example.com/x").rule], ["approve", "grant:g1"]);
  assert.equal(wait("implementer", "https://docs.example.com/x").rule, "grant:g1");
  assert.equal(wait("reviewer", "https://example.com/x").decision, "pending");
  assert.equal(wait("reviewer", "https://example.com/x", { ...grant, role: "*" }).rule, "grant:g1");
  for (const url of ["https://example.com.evil.example/x", "https://evil-example.com/x", "https://example.com@evil.example/x", "https://u:p@example.com/x", "http://example.com/x", "https://example.com:8443/x"]) {
    assert.equal(wait("implementer", url).decision, "pending", url);
  }
  // The grant covers a fetch only, not a command that spells the same words.
  assert.equal(covers(grant, { role: "implementer", provider: "claude" }, { kind: "command", command: "fetch example.com", subject: "fetch example.com" }), false);
});

test("fetch trust: the kit default list holds official sites and no host where anyone can publish", () => {
  assert.ok(DEFAULT_TRUSTED_DOMAINS.includes("developer.mozilla.org"));
  for (const bad of ["github.com", "gist.github.com", "githubusercontent.com", "raw.githubusercontent.com", "github.io"]) assert.ok(!DEFAULT_TRUSTED_DOMAINS.includes(bad), bad);
});

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

test("migration: the key adds up across the repository config and a profile, on top of the kit list", () => {
  const root = tmp("apm-trust-repo-");
  const env = { APM_CONFIG_HOME: tmp("apm-trust-home-"), XDG_STATE_HOME: tmp("apm-trust-state-"), HOME: "/nonexistent" };
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), "maintainers: [alice]\npermissions:\n  trustedDomains: [example.com]\nlabels: []\n");
  const store = new ConfigStore({ root, slug: "acme/widgets", env });
  store.writeProfileText("mine", "permissions:\n  trustedDomains: [docs.example.org, example.com]\n", { by: "alice" });
  store.use("mine", "alice");
  const r = resolveConfig(store, { runtime: false, local: true });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.config.permissions.trustedDomains, [...DEFAULT_TRUSTED_DOMAINS, "example.com", "docs.example.org"]);
});

test("fetch trust config: an entry with a scheme, a path, a port, a wildcard, capitals or an IP fails validation", () => {
  const node = nodeAt("permissions.trustedDomains");
  assert.deepEqual(validateValue(["example.com", "docs.example.org"], node).errors, []);
  for (const bad of ["https://example.com", "example.com/docs", "example.com:443", "*.example.com", "Example.com", "1.2.3.4", "localhost", ""]) {
    assert.ok(validateValue([bad], node).errors.length > 0, bad);
  }
});

// loadConfig reads the layers without the kit layer, so validateConfig must add the kit trust list itself.
const withProfile = (name, repoExtra = "", profileYaml = "balancer:\n  enabled: false\n") => {
  const root = repo(name);
  const file = path.join(root, ".github", "apm", "config.yml");
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}\n${repoExtra}`);
  const store = storeFor(root);
  store.writeMachineProfile("mine", profileYaml, { by: BY, replace: true });
  fs.writeFileSync(path.join(store.env.APM_CONFIG_HOME, "settings.yml"), "profiles: {default: mine}\n");
  return root;
};

for (const [name, key, value] of [["suffix", "trustedDomains", "[com]"], ["string", "trustedDomains", "bad"], ["port", "loopbackPorts", "[bad]"]]) {
  test(`repository rejects permissions.${key} = ${value}`, () => {
    const root = withProfile(name);
    fs.appendFileSync(path.join(root, ".github", "apm", "config.yml"), `\npermissions:\n  ${key}: ${value}\n`);
    const field = `permissions.${key}`;
    assert.ok(resolveConfig(storeFor(root)).errors.some((error) => error.includes(field)));
    assert.throws(() => loadConfig(root), (e) => e.message.includes(field));
  });
}

test("unknown and renamed repository keys still warn", () => {
  const root = withProfile("warnings", "unknownKey: true\n");
  const file = path.join(root, ".github", "apm", "config.yml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("dispatch:", "dispatch:\n  maxImplementers: 2"));
  const { warnings } = resolveConfig(storeFor(root));
  assert.ok(warnings.some((w) => w.includes("unknownKey")));
  assert.ok(warnings.some((w) => w.includes("maxImplementers")));
});

test("fetch trust loadConfig: with no key in any layer, the list is the kit list (AC-1)", () => {
  const root = withProfile("trust-none");
  assert.deepEqual(loadConfig(root).permissions.trustedDomains, DEFAULT_TRUSTED_DOMAINS);
});

test("fetch trust loadConfig: repository and profile entries come after the kit list, without duplicates (AC-2)", () => {
  const root = withProfile("trust-both", "permissions:\n  trustedDomains: [example.com, docs.example.org, example.com, nodejs.org]\n");
  const list = loadConfig(root).permissions.trustedDomains;
  assert.deepEqual(list, [...new Set([...DEFAULT_TRUSTED_DOMAINS, "example.com", "docs.example.org"])]);
  assert.equal(new Set(list).size, list.length);
});

test("fetch trust loadConfig: every additive schema list with a kit default reaches the loaded config (AC-3)", () => {
  const found = [];
  const walk = (n, at) => {
    if (n.t === "object") for (const [k, f] of Object.entries(n.fields)) walk(f, [...at, k]);
    else if (n.t === "list" && n.additive && Array.isArray(n.default) && n.default.length) found.push(at);
  };
  walk(SCHEMA, []);
  assert.ok(found.some((at) => at.join(".") === "permissions.trustedDomains"));
  const root = withProfile("trust-guard");
  const loaded = loadConfig(root);
  const defaults = kitDefaults();
  for (const at of found) {
    const read = (o) => at.reduce((v, k) => v?.[k], o);
    assert.deepEqual(read(loaded), read(defaults), at.join("."));
  }
});

test("fetch trust loadConfig: the loaded list lets the broker allow a kit host and still hold any other (AC-4)", () => {
  const root = withProfile("trust-broker");
  const c = { ...ctx, trustedDomains: loadConfig(root).permissions.trustedDomains };
  assert.deepEqual([ask("implementer", fetchOf("https://nodejs.org/x"), [], c).decision, ask("implementer", fetchOf("https://nodejs.org/x"), [], c).rule], ["approve", "rule:fetch trusted"]);
  assert.equal(ask("implementer", fetchOf("https://example.com/x"), [], c).rule, "needs:fetch");
});

test("fetch trust loadConfig: the other permissions keys stay as given (AC-5)", () => {
  const root = withProfile("trust-keys");
  storeFor(root).editSettings({ "permissions.loopbackPorts": [3000], "permissions.askTimeout": "5m" }, { by: BY });
  const p = loadConfig(root).permissions;
  assert.deepEqual(p.loopbackPorts, [3000]);
  assert.equal(p.askTimeout, "5m");
});
