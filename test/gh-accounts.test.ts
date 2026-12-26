import assert from "node:assert/strict";
import { test } from "node:test";
import { ghAccountsResult, settingsSchema } from "../shared/contracts.ts";
import { listAccounts, parseGhAccounts } from "../server/gh.ts";
import { accountRows, githubKind, refusedField, staleAccountError } from "../client/github-flow.ts";
import { t } from "../client/i18n/index.ts";

// No real gh: the runner is injected.
const entry = (login: string, active: boolean, extra: object = {}) => ({ state: "success", active, host: "github.com", login, token: "gho_SECRET", scopes: "repo", gitProtocol: "https", tokenSource: "keyring", ...extra });
const status = (...entries: object[]) => JSON.stringify({ hosts: { "github.com": entries } });
const ok = (stdout: string) => async () => ({ stdout });
const fail = (e: object) => async () => { throw Object.assign(new Error("failed"), e); };
const detect = async () => "detected";

test("parseGhAccounts keeps only login and active, never a token (AC-1, AC-2)", () => {
  const accounts = parseGhAccounts(status(entry("me", true), entry("other", false)));
  assert.deepEqual(accounts, [{ login: "me", active: true }, { login: "other", active: false }]);
  assert.equal(JSON.stringify(accounts).includes("gho_SECRET"), false);
  for (const a of accounts!) assert.deepEqual(Object.keys(a).sort(), ["active", "login"]);
});

test("parseGhAccounts drops signed-out entries and other hosts; rejects other shapes", () => {
  assert.deepEqual(parseGhAccounts(status(entry("gone", true, { state: "error" }), entry("me", false))), [{ login: "me", active: false }]);
  assert.deepEqual(parseGhAccounts(JSON.stringify({ hosts: { "ghe.example.com": [entry("x", true)] } })), []);
  assert.equal(parseGhAccounts("not json"), null);
  assert.equal(parseGhAccounts("[]"), null);
});

test("listAccounts: one account, several accounts; the call is read-only and tokenless (AC-1, AC-3)", async () => {
  const seen: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const runner = (stdout: string) => async (_p: string, args: string[], env: NodeJS.ProcessEnv) => { seen.push({ args, env }); return { stdout }; };
  const before = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GH_TOKEN = "env-token";
  process.env.GITHUB_TOKEN = "env-token2";
  let one, many;
  try {
    one = await listAccounts("gh", detect, runner(status(entry("me", true))));
    many = await listAccounts("gh", detect, runner(status(entry("me", true), entry("other", false))));
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  assert.deepEqual(one, { accounts: [{ login: "me", active: true }], json: true, missing: false, error: null });
  assert.equal(many.accounts.length, 2);
  assert.deepEqual(seen[0].args, ["auth", "status", "--hostname", "github.com", "--json", "hosts"]);
  assert.equal(seen[0].args.includes("--show-token"), false);
  assert.equal(seen[0].env.GH_TOKEN, undefined);
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined);
  assert.equal(ghAccountsResult.strict().safeParse(one).success, true);
});

test("listAccounts: the RPC result holds no token and no field beyond the documented ones (AC-2)", async () => {
  const r = await listAccounts("gh", detect, ok(status(entry("me", true))));
  assert.equal(JSON.stringify(r).includes("SECRET"), false);
  assert.deepEqual(Object.keys(r).sort(), ["accounts", "error", "json", "missing"]);
});

test("listAccounts: a signed-out account still listed by a failing gh; no accounts at all (AC-3)", async () => {
  const exit1 = await listAccounts("gh", detect, fail({ stdout: status(entry("gone", true, { state: "error" })) }));
  assert.deepEqual(exit1.accounts, []);
  assert.equal(exit1.json, true);
  const none = await listAccounts("gh", detect, fail({ stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login" }));
  assert.deepEqual(none, { accounts: [], json: true, missing: false, error: null });
});

test("listAccounts: an offline gh (state timeout) is not signed out", async () => {
  const r = await listAccounts("gh", detect, ok(status(entry("me", true, { state: "timeout" }))));
  assert.deepEqual(r.accounts, []);
  assert.equal(r.error, "gh could not reach github.com");
  const partial = await listAccounts("gh", detect, ok(status(entry("me", true), entry("other", false, { state: "timeout" }))));
  assert.deepEqual(partial.accounts, [{ login: "me", active: true }]);
  assert.equal(partial.error, "gh could not reach github.com");
  assert.equal((await listAccounts("gh", detect, ok(status(entry("me", true))))).error, null);
});

test("listAccounts: no gh gives missing (AC-3)", async () => {
  const r = await listAccounts("/nope/gh", detect, fail({ code: "ENOENT" }));
  assert.deepEqual(r, { accounts: [], json: true, missing: true, error: null });
});

test("listAccounts: a gh without JSON output falls back to the detected login (AC-3)", async () => {
  const r = await listAccounts("gh", detect, fail({ stderr: "unknown flag: --json" }));
  assert.deepEqual(r, { accounts: [{ login: "detected", active: true }], json: false, missing: false, error: null });
  const noLogin = await listAccounts("gh", async () => { throw new Error("x"); }, fail({ stderr: "unknown flag: --json" }));
  assert.deepEqual(noLogin.accounts, []);
  assert.equal(noLogin.json, false);
});

test("listAccounts: another failure is reported", async () => {
  const r = await listAccounts("gh", detect, fail({ stderr: "network down" }));
  assert.equal(r.accounts.length, 0);
  assert.match(r.error ?? "", /network down/);
});

const res = (accounts: { login: string; active: boolean }[], json = true, missing = false) => ({ accounts, json, missing, error: null });
const me = { login: "me", active: true };
const other = { login: "other", active: false };

test("githubKind: the choice shows only with a real choice (AC-4)", () => {
  assert.equal(githubKind(undefined, "", "pending"), "loading");
  assert.equal(githubKind(res([me]), "", "signed-in"), "single");
  assert.equal(githubKind(res([me]), "me", "signed-in"), "single");
  assert.equal(githubKind(res([me, other]), "", "signed-in"), "choose");
  assert.equal(githubKind(res([me]), "gone", "signed-in"), "choose"); // saved account signed out
  assert.equal(githubKind(res([]), "", "signed-out"), "signed-out");
  assert.equal(githubKind(undefined, "", "signed-out"), "signed-out");
  assert.equal(githubKind(res([], true, true), "", "failed"), "missing");
  assert.equal(githubKind(res([me], false), "", "signed-in"), "typed");
});

test("githubKind: offline is not signed out; an older gh with no account is signed out", () => {
  const offline = { accounts: [], json: true, missing: false, error: "gh could not reach github.com" };
  assert.equal(githubKind(offline, "", "signed-in"), "single");
  assert.equal(githubKind(offline, "me", "signed-in"), "single");
  assert.equal(githubKind({ ...offline, accounts: [me] }, "other", "signed-in"), "single");
  assert.equal(staleAccountError({ ...offline, accounts: [me] }, "other", t), null);
  assert.equal(githubKind(res([], false), "", "signed-out"), "signed-out");
  assert.equal(githubKind(res([], false), "", "signed-in"), "typed");
});

test("saved ghUser and ghPath select the matching row and the Advanced value after an upgrade (AC-7)", () => {
  const stored = settingsSchema.parse({ repos: ["a/b"], ghUser: "other", ghPath: "/opt/gh" });
  assert.equal(githubKind(res([me, other]), stored.ghUser, "signed-in"), "choose");
  const rows = accountRows([me, other], stored.ghUser);
  assert.deepEqual(rows.accounts.map((r) => [r.login, r.current]), [["me", false], ["other", true]]);
  assert.equal(rows.useActive.current, false);
  assert.equal(stored.ghPath, "/opt/gh");
  assert.equal(accountRows([me, other], "").useActive.current, true);
});

test("a saved account that is signed out is a selected row with an error beside the choice (AC-3, AC-4)", () => {
  const rows = accountRows([me], "gone");
  assert.deepEqual(rows.accounts[0], { login: "gone", active: false, current: true, signedOut: true });
  assert.equal(staleAccountError(res([me]), "gone", t), "gone is not signed in to gh");
  assert.equal(staleAccountError(res([me]), "me", t), null);
  assert.equal(staleAccountError(res([me]), "", t), null);
  assert.equal(staleAccountError(res([]), "gone", t), null);
});

test("a refused Save shows beside the account or path that changed (AC-6)", () => {
  const saved = { ghUser: "", ghPath: "gh" };
  assert.equal(refusedField(saved, { ghUser: "other", ghPath: "gh" }), "ghUser");
  assert.equal(refusedField(saved, { ghUser: "", ghPath: "/x/gh" }), "ghPath");
  assert.equal(refusedField(saved, saved), "repos");
});
