import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { docsCurrent, docsStale, groupDocs, readErrorText } from "../client/docs-groups.ts";
import { t } from "../client/i18n/index.ts";
import { createDocs, DOCS_MAX_BYTES, type DocsDeps, type DocsFile } from "../server/docs.ts";

const CHECKOUT = "/work/widgets";
const TRACKED = ["README.md", "docs/board.md", "workflow/spec/states.md", "docs/link.md"];

type Over = Partial<DocsDeps> & {
  real?: Record<string, string>; // path -> real path (a missing key is its own real path)
  files?: Record<string, string>; // real path -> text
  file?: Partial<DocsFile>; // overrides on the opened file
};

// Fake file system: no git, disk or network. The opened file's id is its real path, as is the id the file system reports.
function fake(over: Over = {}) {
  const real: Record<string, string> = { [CHECKOUT]: CHECKOUT, ...over.real };
  const files = over.files ?? {};
  const calls: string[] = [];
  const realOf = (p: string) => real[p] ?? p;
  const deps: DocsDeps = {
    tracked: over.tracked ?? (async () => Buffer.from([...TRACKED, "src/code.ts"].reverse().join("\0") + "\0")),
    realpath: over.realpath ?? (async (p) => { calls.push(`realpath ${p}`); return realOf(p); }),
    open: over.open ?? (async (p) => {
      calls.push(`open ${p}`);
      return {
        isFile: true, id: realOf(p), close: async () => { calls.push("close"); },
        read: async (max) => { calls.push("read"); return Buffer.from(files[realOf(p)] ?? "").subarray(0, max); },
        ...over.file,
      };
    }),
    idOf: over.idOf ?? (async (p) => p),
    toplevel: over.toplevel ?? (async (c) => c),
    remote: over.remote ?? (async () => "acme/widgets"),
    join,
  };
  return { docs: createDocs(deps), calls };
}

test("list returns the tracked Markdown files, sorted", async () => {
  const { docs } = fake();
  assert.deepEqual(await docs.list(CHECKOUT), ["README.md", "docs/board.md", "docs/link.md", "workflow/spec/states.md"]);
});

test("list drops an entry that is not Markdown and an empty trailing entry", async () => {
  const { docs } = fake({ tracked: async () => Buffer.from("a.md\0b.txt\0") });
  assert.deepEqual(await docs.list(CHECKOUT), ["a.md"]);
});

test("list rejects when the directory is not a checkout", async () => {
  const { docs } = fake({ tracked: async () => { throw new Error("not a git repository"); } });
  await assert.rejects(docs.list(CHECKOUT), /not a git repository/);
});

test("list leaves out a name that is not valid UTF-8, so it cannot stand for another file", async () => {
  const bad = Buffer.concat([Buffer.from("docs/"), Buffer.from([0xff]), Buffer.from(".md\0ok.md\0")]);
  const { docs, calls } = fake({ tracked: async () => bad });
  assert.deepEqual(await docs.list(CHECKOUT), ["ok.md"]);
  await assert.rejects(docs.read(CHECKOUT, "docs/\uFFFD.md"), /not a tracked/);
  assert.deepEqual(calls, []);
});

test("list keeps a name exactly: a leading U+FEFF is not dropped, so it cannot stand for another file", async () => {
  const name = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("notes.md")]);
  const { docs } = fake({ tracked: async () => Buffer.concat([name, Buffer.from("\0notes.md\0")]) });
  assert.deepEqual(await docs.list(CHECKOUT), ["notes.md", "\uFEFFnotes.md"]);
  assert.deepEqual(await fake({ tracked: async () => Buffer.concat([name, Buffer.from("\0")]) }).docs.list(CHECKOUT), ["\uFEFFnotes.md"]);
});

test("checkout returns the real path of a saved path that is a link, and later calls use it", async () => {
  const { docs } = fake({ real: { "/saved/link": CHECKOUT }, toplevel: async () => CHECKOUT });
  assert.equal(await docs.checkout("/saved/link", "acme/widgets"), CHECKOUT);
});

test("list and read use one predicate: a tracked name with a drive prefix is in neither", async () => {
  const { docs } = fake({ tracked: async () => Buffer.from("C:notes.md\0ok.md\0") });
  assert.deepEqual(await docs.list(CHECKOUT), ["ok.md"]);
  await assert.rejects(docs.read(CHECKOUT, "C:notes.md"), /relative/);
});

test("read returns the text of a tracked file", async () => {
  const { docs } = fake({ files: { [`${CHECKOUT}/docs/board.md`]: "# Board" } });
  assert.deepEqual(await docs.read(CHECKOUT, "docs/board.md"), { path: "docs/board.md", text: "# Board" });
});

test("read refuses a path outside the repository, a non-Markdown path and an untracked file", async () => {
  for (const [path, why] of [
    ["../x.md", /relative/], ["docs/../../x.md", /relative/], ["/etc/passwd.md", /relative/], ["C:\\x.md", /relative/], ["docs\\..\\x.md", /relative/], ["a\0b.md", /relative/], [".git/notes.md", /relative/], ["a/.git/notes.md", /relative/],
    ["package.json", /not a Markdown/], ["README.md.txt", /not a Markdown/],
    ["docs/untracked.md", /not a tracked/],
  ] as const) {
    const { docs, calls } = fake();
    await assert.rejects(docs.read(CHECKOUT, path), why, path);
    assert.deepEqual(calls, [], `${path} reached the file system`);
  }
});

test("read refuses a tracked symlink whose real path leaves the checkout", async () => {
  const { docs, calls } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: "/etc/secret.md" }, files: { "/etc/secret.md": "secret" } });
  await assert.rejects(docs.read(CHECKOUT, "docs/link.md"), /resolves outside/);
  assert.ok(!calls.includes("read"));
  assert.ok(calls.includes("close"));
});

test("read refuses a sibling directory that shares the checkout's name as a prefix", async () => {
  const { docs } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: `${CHECKOUT}-other/x.md` } });
  await assert.rejects(docs.read(CHECKOUT, "docs/link.md"), /resolves outside/);
});

test("read refuses a tracked symlink to another file inside the checkout, such as an untracked or ignored one", async () => {
  for (const target of [`${CHECKOUT}/README.md`, `${CHECKOUT}/notes-ignored.md`, `${CHECKOUT}/.git/x.md`]) {
    const { docs, calls } = fake({ real: { [`${CHECKOUT}/docs/link.md`]: target }, files: { [target]: "# Other" } });
    await assert.rejects(docs.read(CHECKOUT, "docs/link.md"), /is a link/, target);
    assert.ok(!calls.includes("read"));
  }
});

test("read refuses a file under a linked folder: the real path is not the tracked name", async () => {
  const { docs } = fake({ real: { [`${CHECKOUT}/docs/board.md`]: `${CHECKOUT}/private/board.md` } });
  await assert.rejects(docs.read(CHECKOUT, "docs/board.md"), /is a link/);
});

test("checkout accepts the top directory of a work tree whose origin is the repository, in any letter case", async () => {
  const { docs } = fake({ remote: async () => "Acme/Widgets" });
  assert.equal(await docs.checkout(CHECKOUT, "acme/widgets"), CHECKOUT);
});

test("checkout is none for no path, a deleted path, another repository, a subdirectory, or no origin", async () => {
  assert.equal(await fake().docs.checkout(null, "acme/widgets"), null);
  assert.equal(await fake({ realpath: async () => { throw new Error("ENOENT"); } }).docs.checkout(CHECKOUT, "acme/widgets"), null);
  assert.equal(await fake({ toplevel: async () => { throw new Error("not a git repository"); } }).docs.checkout(CHECKOUT, "acme/widgets"), null);
  assert.equal(await fake({ remote: async () => "acme/other" }).docs.checkout(CHECKOUT, "acme/widgets"), null);
  assert.equal(await fake({ remote: async () => null }).docs.checkout(CHECKOUT, "acme/widgets"), null);
  // The saved path is a subdirectory of a work tree whose origin matches: its `ls-files` would list only that folder.
  assert.equal(await fake({ toplevel: async () => "/work" }).docs.checkout(CHECKOUT, "acme/widgets"), null);
});

test("read refuses when the opened file is not the file at the verified real path (a link swapped in flight)", async () => {
  const { docs, calls } = fake({ file: { id: "outside:1" } });
  await assert.rejects(docs.read(CHECKOUT, "README.md"), /changed while/);
  assert.ok(!calls.includes("read"));
});

test("read refuses a tracked file replaced by a FIFO or another non-regular file, and reads nothing", async () => {
  const { docs, calls } = fake({ file: { isFile: false } });
  await assert.rejects(docs.read(CHECKOUT, "README.md"), /not a regular file/);
  assert.ok(!calls.includes("read"));
  assert.ok(calls.includes("close"));
});

test("read refuses a file above the size cap, also one that grew after it was opened", async () => {
  const { docs } = fake({ file: { read: async (max) => Buffer.alloc(max) } });
  await assert.rejects(docs.read(CHECKOUT, "README.md"), /larger than/);
  const exact = fake({ file: { read: async () => Buffer.alloc(DOCS_MAX_BYTES, "a") } });
  assert.equal((await exact.docs.read(CHECKOUT, "README.md")).text.length, DOCS_MAX_BYTES);
});

test("a file system error names only the repository-relative path", async () => {
  for (const over of [
    { realpath: async (p: string) => { throw new Error(`ENOENT: no such file or directory, realpath '${p}'`); } },
    { open: async (p: string) => { throw new Error(`EACCES: permission denied, open '${p}'`); } },
    { file: { read: async () => { throw new Error(`EIO: read of ${CHECKOUT}/README.md`); } } },
    { idOf: async (p: string) => { throw new Error(`ENOENT: stat '${p}'`); } },
  ] as Over[]) {
    const { docs } = fake(over);
    await assert.rejects(docs.read(CHECKOUT, "README.md"), (e: Error) => e.message.includes("README.md") && !e.message.includes(CHECKOUT));
  }
});

test("the file list groups by folder: root, docs, workflow/spec, then the others by name", () => {
  const groups = groupDocs(["workflow/spec/states.md", "z/x.md", "docs/design.md", "README.md", "a/b/c.md", "docs/board.md", "CONTRIBUTING.md"], t);
  assert.deepEqual(groups.map((g) => g.title), ["Repository root", "docs/", "workflow/spec/", "a/b/", "z/"]);
  assert.deepEqual(groups[0]!.files.map((f) => f.name), ["CONTRIBUTING.md", "README.md"]);
  assert.deepEqual(groups[1]!.files, [{ path: "docs/board.md", name: "board.md" }, { path: "docs/design.md", name: "design.md" }]);
});

test("the open file is kept while it is tracked; an untracked one gives the list on a phone and the first file on a wide screen", () => {
  const paths = ["docs/b.md", "README.md"];
  assert.equal(docsCurrent(paths, "docs/b.md", true), "docs/b.md");
  assert.equal(docsCurrent(paths, "docs/b.md", false), "docs/b.md");
  assert.equal(docsCurrent(paths, "gone.md", true), null);
  assert.equal(docsCurrent(paths, "gone.md", false), "README.md");
  assert.equal(docsCurrent(paths, null, true), null);
  assert.equal(docsCurrent(paths, null, false), "README.md");
  assert.equal(docsCurrent([], null, false), null);
});

test("the kept file is stale only when the list is known and no longer tracks it", () => {
  const paths = ["README.md"];
  assert.equal(docsStale(true, paths, "gone.md"), true);
  assert.equal(docsStale(true, paths, "README.md"), false);
  assert.equal(docsStale(true, paths, null), false);
  assert.equal(docsStale(false, [], "gone.md"), false);
});

test("the read-error banner drops the path that the server refusal repeats", () => {
  assert.equal(readErrorText("docs/a.md", "Can't read docs/a.md: it is not a regular file.", t), "Couldn't read this file: it is not a regular file.");
  assert.equal(readErrorText("docs/a.md", "Request timed out", t), "Couldn't read this file: Request timed out");
  // The path is matched as plain text, so regex characters in it do not matter.
  assert.equal(readErrorText("a(b)+.md", "Can't read a(b)+.md: gone.", t), "Couldn't read this file: gone.");
});
