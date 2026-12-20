import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { groupDocs } from "../client/docs-groups.ts";
import { createDocs, DOCS_MAX_BYTES, type DocsDeps } from "../server/docs.ts";

const CHECKOUT = "/work/widgets";
const TRACKED = ["README.md", "docs/board.md", "workflow/spec/states.md", "docs/link.md"];

// Fake file system: real paths are the map's values; a missing key is a missing file. No git, disk or network.
function fake(over: Partial<DocsDeps> & { real?: Record<string, string>; files?: Record<string, string> } = {}) {
  const real: Record<string, string> = { [CHECKOUT]: CHECKOUT, ...over.real };
  const files = over.files ?? {};
  const calls: string[] = [];
  const deps: DocsDeps = {
    tracked: over.tracked ?? (async () => [...TRACKED, "src/code.ts"].filter((p) => p.endsWith(".md")).reverse().join("\0") + "\0"),
    realpath: over.realpath ?? (async (p) => { calls.push(`realpath ${p}`); return real[p] ?? p; }),
    size: over.size ?? (async (p) => (files[p] ?? "").length),
    readFile: over.readFile ?? (async (p) => { calls.push(`read ${p}`); return files[p] ?? ""; }),
    join,
  };
  return { docs: createDocs(deps), calls };
}

test("list returns the tracked Markdown files, sorted", async () => {
  const { docs } = fake();
  assert.deepEqual(await docs.list(CHECKOUT), ["README.md", "docs/board.md", "docs/link.md", "workflow/spec/states.md"]);
});

test("list drops an entry that is not Markdown and an empty trailing entry", async () => {
  const { docs } = fake({ tracked: async () => "a.md\0b.txt\0" });
  assert.deepEqual(await docs.list(CHECKOUT), ["a.md"]);
});

test("list rejects when the directory is not a checkout", async () => {
  const { docs } = fake({ tracked: async () => { throw new Error("not a git repository"); } });
  await assert.rejects(docs.list(CHECKOUT), /not a git repository/);
});

test("read returns the text of a tracked file", async () => {
  const { docs } = fake({ files: { [`${CHECKOUT}/docs/board.md`]: "# Board" } });
  assert.deepEqual(await docs.read(CHECKOUT, "docs/board.md"), { path: "docs/board.md", text: "# Board" });
});

test("read refuses a path outside the repository, a non-Markdown path and an untracked file", async () => {
  for (const [path, why] of [
    ["../x.md", /relative/], ["docs/../../x.md", /relative/], ["/etc/passwd.md", /relative/], ["C:\\x.md", /relative/], ["docs\\..\\x.md", /relative/], ["a\0b.md", /relative/],
    ["package.json", /not a Markdown/], ["README.md.txt", /not a Markdown/],
    ["docs/untracked.md", /not a tracked/],
  ] as const) {
    const { docs, calls } = fake({ files: {} });
    await assert.rejects(docs.read(CHECKOUT, path), why, path);
    assert.deepEqual(calls, [], `${path} reached the file system`);
  }
});

test("read refuses a tracked symlink whose real path leaves the checkout", async () => {
  const { docs, calls } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: "/etc/secret.md" }, files: { "/etc/secret.md": "secret" } });
  await assert.rejects(docs.read(CHECKOUT, "docs/link.md"), /resolves outside/);
  assert.ok(!calls.some((c) => c.startsWith("read ")));
});

test("read refuses a sibling directory that shares the checkout's name as a prefix", async () => {
  const { docs } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: `${CHECKOUT}-other/x.md` } });
  await assert.rejects(docs.read(CHECKOUT, "docs/link.md"), /resolves outside/);
});

test("read follows a symlink that stays inside the checkout", async () => {
  const { docs } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: `${CHECKOUT}/README.md` }, files: { [`${CHECKOUT}/README.md`]: "# Readme" } });
  assert.equal((await docs.read(CHECKOUT, "docs/link.md")).text, "# Readme");
});

test("read refuses a file above the size cap and reads nothing", async () => {
  const { docs, calls } = fake({ size: async () => DOCS_MAX_BYTES + 1 });
  await assert.rejects(docs.read(CHECKOUT, "README.md"), /larger than/);
  assert.ok(!calls.some((c) => c.startsWith("read ")));
});

test("the file list groups by folder: root, docs, workflow/spec, then the others by name", () => {
  const groups = groupDocs(["workflow/spec/states.md", "z/x.md", "docs/design.md", "README.md", "a/b/c.md", "docs/board.md", "CONTRIBUTING.md"]);
  assert.deepEqual(groups.map((g) => g.title), ["Repository root", "docs/", "workflow/spec/", "a/b/", "z/"]);
  assert.deepEqual(groups[0]!.files.map((f) => f.name), ["CONTRIBUTING.md", "README.md"]);
  assert.deepEqual(groups[1]!.files, [{ path: "docs/board.md", name: "board.md" }, { path: "docs/design.md", name: "design.md" }]);
});

test("read of a tracked file that is missing on disk gives an error with no host path", async () => {
  const { docs } = fake({ realpath: async (p) => { if (p.endsWith("README.md")) throw new Error(`ENOENT: no such file or directory, realpath '${p}'`); return p; } });
  await assert.rejects(docs.read(CHECKOUT, "README.md"), (e: Error) => /not in the checkout/.test(e.message) && !e.message.includes(CHECKOUT));
});
