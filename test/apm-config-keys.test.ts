// The `apm.config.keys` read: the server runs `config --keys --json` in the checkout once, checks the output with the
// zod schema and redacts every text. It changes no existing read. Fakes only: no process, no port, no network.
import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { createApm, type ApmDeps } from "../server/apm.ts";
import { configExplain, configGet, configKeys, permissionsGet } from "../shared/contracts.ts";

const row = { key: "maintainers", value: ["alice"], level: "repo", layer: "repo", file: ".github/apm/config.yml", keyPath: "maintainers", home: "repo", change: "pr" };
const out = { profile: "top3", revision: "r1", rows: [row], warnings: [], errors: [] };

test("the repository file label is optional", () => {
  const input = { ...out, repo: "acme/widgets" };
  assert.equal(configKeys.output.parse(input).repoFile, undefined);
  assert.equal(configKeys.output.parse({ ...input, repoFile: row.file }).repoFile, row.file);
});

function fake(output: unknown) {
  const calls: string[][] = [];
  const deps = {
    checkoutOf: async (repo: string) => (repo === "acme/widgets" ? "/src/widgets" : null),
    checkRepo: async (repo: string) => {
      if (repo !== "acme/widgets") throw new Error(`${repo} is not one of the configured repositories.`);
      return repo;
    },
    cli: async (_checkout: string, args: string[]) => {
      calls.push(args);
      return JSON.stringify(output);
    },
  } as unknown as ApmDeps;
  return { apm: createApm(deps), calls };
}

test("keys: runs `config --keys --json` in the checkout and returns the rows with the repository", async () => {
  const f = fake(out);
  const r = await f.apm.keys("acme/widgets");
  assert.deepEqual(f.calls, [["config", "--keys", "--json"]]);
  assert.deepEqual(r, { ...out, repo: "acme/widgets" });
  assert.deepEqual(configKeys.output.parse(r).rows[0].change, "pr");
  await assert.rejects(f.apm.keys("acme/other"), /not one of the configured/);
});

test("keys: warnings and errors pass through redact, so a path of this machine never leaves the server", async () => {
  const home = os.homedir();
  const f = fake({ ...out, warnings: [`${home}/.config/apm/settings.yml: old location`], errors: ["host check: fine"] });
  const r = await f.apm.keys("acme/widgets");
  assert.equal(JSON.stringify(r).includes(home), false);
  assert.match(r.warnings[0], /<redacted>/);
});

test("keys: an output that breaks the schema is refused, and the optional fields pass", async () => {
  await assert.rejects(fake({ ...out, rows: [{ ...row, change: "somewhere" }] }).apm.keys("acme/widgets"));
  await assert.rejects(fake({ ...out, rows: [{ ...row, level: "user" }] }).apm.keys("acme/widgets"));
  const f = fake({ ...out, rows: [{ ...row, key: "mcp.servers.a.env[0]", value: "TOKEN", secret: "not set" }, { ...row, key: "x", value: null, home: null, change: "hand", note: "not set" }] });
  const r = await f.apm.keys("acme/widgets");
  assert.equal(r.rows[0].secret, "not set");
  assert.equal(r.rows[1].home, null);
});

test("the existing config RPCs keep their names and inputs", () => {
  assert.equal(configKeys.name, "apm.config.keys");
  assert.equal(configGet.name, "apm.config.get");
  assert.equal(configExplain.name, "apm.config.explain");
  assert.equal(permissionsGet.name, "apm.permissions.get");
  assert.deepEqual(configKeys.input.parse({ repo: "acme/widgets" }), { repo: "acme/widgets" });
});
