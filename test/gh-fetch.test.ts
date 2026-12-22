// gh() answers read-only `gh api` calls with in-process fetch when the board has a token for the chosen account. A fake `gh`
// script stands in for the CLI (it logs every call), and an injected fetch stands in for the network: no real connection.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fetchRoute, gh, useFetch } from "../server/gh.ts";

const dirs: string[] = [];
const restore: (() => void)[] = [];
afterEach(() => {
  while (restore.length) restore.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TOKEN = "tok-secret-123";
// `gh auth token` prints the token (and is logged as "auth"); every other call is logged and prints SUBPROCESS.
function rig(user = "alice") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ghfetch-"));
  dirs.push(dir);
  const ghPath = path.join(dir, "gh");
  fs.writeFileSync(ghPath, `#!/bin/sh\necho "$*" >> "${dir}/calls"\nif [ "$1" = auth ]; then echo ${TOKEN}; exit 0; fi\nif [ -e "${dir}/fail" ]; then echo "boom from gh" >&2; exit 1; fi\necho SUBPROCESS\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "calls"), "");
  const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter((l) => l && !l.startsWith("auth "));
  return { settings: { ghUser: user, ghPath }, calls, failGh: () => fs.writeFileSync(path.join(dir, "fail"), "") };
}
type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
function fakeFetch(answer: { status?: number; text?: string } | Error) {
  const seen: Seen[] = [];
  restore.push(useFetch(async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (answer instanceof Error) throw answer;
    const status = answer.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => answer.text ?? "{}" };
  }));
  return seen;
}

test("fetchRoute accepts the read-only shapes (AC-1)", () => {
  assert.deepEqual(fetchRoute(["api", "repos/a/b/pulls/3"]), { url: "https://api.github.com/repos/a/b/pulls/3", method: "GET", headers: {}, field: undefined });
  assert.equal(fetchRoute(["api", "repos/a/b/pulls/3", "-X", "GET"])?.method, "GET");
  assert.equal(fetchRoute(["api", "repos/a/b/contents/x.yml?ref=main", "-H", "Accept: application/vnd.github.raw"])?.headers.Accept, "application/vnd.github.raw");
  assert.equal(fetchRoute(["api", "user", "--jq", ".login"])?.field, "login");
  const g = fetchRoute(["api", "graphql", "-f", "query=query { viewer { login } }", "-f", "owner=a"]);
  assert.equal(g?.url, "https://api.github.com/graphql");
  assert.deepEqual(JSON.parse(g!.body!), { query: "query { viewer { login } }", variables: { owner: "a" } });
});

test("fetchRoute refuses every write and unsupported shape (AC-2)", () => {
  const no: string[][] = [
    ["api", "repos/a/b/issues/1", "-X", "POST"],
    ["api", "repos/a/b/issues/1", "-X", "PATCH", "-f", "state=closed"],
    ["api", "repos/a/b/issues/1", "-X", "DELETE"],
    ["api", "repos/a/b/issues/1/comments", "--input", "-"],
    ["api", "repos/a/b/issues", "--paginate"],
    ["api", "repos/a/b/issues", "-F", "x=1"],
    ["api", "repos/a/b/issues/1/comments", "-f", "body=hi"],
    ["api", "user", "--jq", ".a.b"],
    ["api", "user", "--jq", "[.[].login]"],
    ["api", "graphql", "-f", "query=mutation { addStar(input: {}) { clientMutationId } }"],
    ["api", "graphql", "-f", "query=query { a } mutation { b }"],
    ["api", "graphql", "-f", "owner=a"],
    ["api", "graphql", "-f", "query=query { viewer { login } }", "-f", "query=mutation { addStar(input: {}) { clientMutationId } }"],
    ["api", "graphql", "-f", "query=query { a }", "-f", "owner=a", "-f", "owner=b"],
    ["api", "graphql", "-f", "query=query { a }", "-f", "operationName=Other"],
    ["api", "graphql", "-f", "query=query { a }", "-f", "labels[]=x"],
    ["api", "graphql", "-f", "query=query { a }", "-f", "meta[k]=x"],
    ["api", "graphql", "-X", "GET", "-f", "query=query { a }"],
    ["api", "graphql", "-F", "n=1", "-f", "query=query { a }"],
    ["api", "repos/a/b", "-H", "X-Other: 1"],
    ["api", "repos/a b"],
    ["api", "-X", "GET", "user"],
    ["pr", "view", "3"],
    ["api"],
  ];
  for (const args of no) assert.equal(fetchRoute(args), null, args.join(" "));
});

test("a read-only call with a token uses fetch, sends the token as a header and spawns no gh call (AC-1)", async () => {
  const t = rig();
  const seen = fakeFetch({ text: '{"login":"alice","id":1}' });
  assert.equal(await gh(["api", "user"], undefined, t.settings), '{"login":"alice","id":1}');
  assert.equal(await gh(["api", "user", "--jq", ".login"], undefined, t.settings), "alice\n");
  assert.equal(seen[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].url, "https://api.github.com/user");
  assert.deepEqual(t.calls(), []);
  const graph = await gh(["api", "graphql", "-f", "query=query { viewer { login } }", "-f", "owner=a"], undefined, t.settings);
  assert.equal(graph, '{"login":"alice","id":1}');
  assert.equal(seen[2].method, "POST");
  assert.deepEqual(t.calls(), []);
});

test("a raw Accept header is sent and the body returned as it is (AC-1)", async () => {
  const t = rig();
  const seen = fakeFetch({ text: "maintainers:\n  - boss\n" });
  assert.equal(await gh(["api", "repos/a/b/contents/.github/apm.yml", "-H", "Accept: application/vnd.github.raw"], undefined, t.settings), "maintainers:\n  - boss\n");
  assert.equal(seen[0].headers.Accept, "application/vnd.github.raw");
});

test("writes, unsupported shapes and an empty account use the gh subprocess (AC-2)", async () => {
  const t = rig();
  const seen = fakeFetch({ text: "from fetch" });
  assert.equal(await gh(["api", "repos/a/b/issues/1", "-X", "PATCH", "-f", "state=closed"], undefined, t.settings), "SUBPROCESS\n");
  assert.equal(await gh(["issue", "view", "1"], undefined, t.settings), "SUBPROCESS\n");
  assert.equal(await gh(["api", "repos/a/b/issues", "--paginate"], undefined, t.settings), "SUBPROCESS\n");
  assert.equal(await gh(["api", "repos/a/b/pulls/1"], "stdin text", t.settings), "SUBPROCESS\n");
  const none = rig("");
  assert.equal(await gh(["api", "user"], undefined, none.settings), "SUBPROCESS\n");
  assert.equal(seen.length, 0);
  assert.equal(none.calls().length, 1);
});

test("a gh that exits without reading its input is no uncaught EPIPE", async () => {
  const t = rig();
  fakeFetch({ text: "from fetch" });
  for (let i = 0; i < 5; i++) assert.equal(await gh(["api", "repos/a/b/pulls/1"], "x".repeat(4 * 1024 * 1024), t.settings), "SUBPROCESS\n");
  t.failGh();
  await assert.rejects(gh(["api", "repos/a/b/pulls/1"], "x".repeat(4 * 1024 * 1024), t.settings), /boom from gh/);
});

test("a rejected fetch, a timeout and a non-2xx answer fall back to gh (AC-3)", async () => {
  for (const answer of [new Error("network down"), Object.assign(new Error("timed out"), { name: "TimeoutError" }), { status: 500 }, { status: 404 }]) {
    const t = rig();
    fakeFetch(answer);
    assert.equal(await gh(["api", "user"], undefined, t.settings), "SUBPROCESS\n");
    assert.equal(t.calls().length, 1);
  }
});

test("a GraphQL answer with errors falls back to gh, which fails on it (AC-3)", async () => {
  const t = rig();
  t.failGh();
  fakeFetch({ text: '{"data":null,"errors":[{"message":"x"}]}' });
  await assert.rejects(gh(["api", "graphql", "-f", "query=query { a }"], undefined, t.settings), /boom from gh/);
});

test("an answer that is not what gh would print for --jq falls back to gh (AC-3)", async () => {
  const t = rig();
  fakeFetch({ text: '{"login":{"a":1}}' });
  assert.equal(await gh(["api", "user", "--jq", ".login"], undefined, t.settings), "SUBPROCESS\n");
});

test("when fetch fails the error text is gh's, and it never holds the token (AC-3)", async () => {
  const t = rig();
  t.failGh();
  fakeFetch({ status: 502, text: `bad gateway ${TOKEN}` });
  await assert.rejects(gh(["api", "user"], undefined, t.settings), (e: Error) => e.message === "boom from gh" && !e.message.includes(TOKEN));
});

test("a 401 drops the cached token, so the next call asks gh for it again (AC-3)", async () => {
  const t = rig();
  fakeFetch({ status: 401 });
  await gh(["api", "user"], undefined, t.settings);
  const auths = () => fs.readFileSync(path.join(path.dirname(t.settings.ghPath), "calls"), "utf8").split("\n").filter((l) => l.startsWith("auth ")).length;
  assert.equal(auths(), 1);
  await gh(["api", "user"], undefined, t.settings);
  assert.equal(auths(), 2);
});

test("the privacy guard still runs before any routing (AC-4)", async () => {
  const t = rig();
  const seen = fakeFetch({ text: "{}" });
  await assert.rejects(gh(["issue", "comment", "1", "--body", "/Users/someone/secret"], undefined, t.settings));
  assert.equal(seen.length, 0);
});
