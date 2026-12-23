// Code-quality lint rules: temporary state is cleaned up (apm/temp-dir-cleanup, apm/timer-needs-handle,
// apm/effect-needs-cleanup) and control flow stays flat (no-else-return, no-lonely-if, max-depth, complexity,
// no-nested-ternary, max-params). Pinned with the ESLint Node API (lintText: no files written, suppressions not applied).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const eslint = new ESLint({ cwd: repo });
const hits = async (code, file, ruleId) => {
  const [result] = await eslint.lintText(code, { filePath: path.join(repo, file) });
  return result.messages.filter((m) => m.ruleId === ruleId);
};

test("no new rule of this file is recorded in eslint-suppressions.json except the function-size rules", () => {
  const recorded = JSON.parse(fs.readFileSync(path.join(repo, "eslint-suppressions.json"), "utf8"));
  const rules = new Set(Object.values(recorded).flatMap((r) => Object.keys(r)));
  for (const rule of ["apm/temp-dir-cleanup", "apm/timer-needs-handle", "apm/effect-needs-cleanup", "apm/effect-needs-deps", "no-else-return", "no-lonely-if", "max-nested-callbacks", "apm/no-fallback-catch"]) {
    assert.equal(rules.has(rule), false, rule);
  }
});

test("temp-dir-cleanup: mkdtemp needs a try right after it whose finally removes the directory", async () => {
  const rule = "apm/temp-dir-cleanup";
  const head = 'import fs from "node:fs";\nimport os from "node:os";\n';
  const ok = `${head}export const f = (g) => {\n  const dir = fs.mkdtempSync(os.tmpdir() + "/x-");\n  try {\n    return g(dir);\n  } finally {\n    fs.rmSync(dir, { recursive: true, force: true });\n  }\n};\n`;
  assert.deepEqual(await hits(ok, "workflow/lib/x.mjs", rule), []);
  const wrapped = `${head}export const f = async (g) => {\n  const dir = fs.realpathSync(await fs.promises.mkdtemp("x-"));\n  try {\n    return g(dir);\n  } finally {\n    await fs.promises.rm(dir, { recursive: true });\n  }\n};\n`;
  assert.deepEqual(await hits(wrapped, "bin/x.mjs", rule), [], "await and realpathSync wrappers pass");

  const gap = `${head}export const f = (g) => {\n  const dir = fs.mkdtempSync("x-");\n  g(dir);\n  try {\n    g(dir);\n  } finally {\n    fs.rmSync(dir, { recursive: true });\n  }\n};\n`;
  assert.equal((await hits(gap, "workflow/lib/x.mjs", rule)).length, 1, "a statement between mkdtemp and try can throw");
  const other = `${head}export const f = (g) => {\n  const dir = fs.mkdtempSync("x-");\n  try {\n    g(dir);\n  } finally {\n    fs.rmSync("elsewhere", { recursive: true });\n  }\n};\n`;
  assert.equal((await hits(other, "workflow/lib/x.mjs", rule)).length, 1, "the finally removes another path");
  assert.equal((await hits(`${head}export const d = fs.mkdtempSync("x-");\n`, "server/x.mjs", rule)).length, 1, "never removed");
  assert.equal((await hits(`${head}export const d = fs.mkdtempSync("x-");\n`, "scripts/x.mjs", rule)).length, 1, "scripts/ are in scope");
  assert.deepEqual(await hits(`${head}export const d = fs.mkdtempSync("x-");\n`, "test/x.mjs", rule), [], "test/ fixtures are out of scope");
});

test("timer-needs-handle: a setInterval whose handle is thrown away fails", async () => {
  const rule = "apm/timer-needs-handle";
  assert.equal((await hits("setInterval(() => 1, 1000);\n", "workflow/lib/x.mjs", rule)).length, 1);
  assert.equal((await hits("globalThis.setInterval(() => 1, 1000);\n", "workflow/lib/x.mjs", rule)).length, 1);
  assert.deepEqual(await hits("export const t = setInterval(() => 1, 1000);\n", "workflow/lib/x.mjs", rule), []);
  assert.deepEqual(await hits("setTimeout(() => 1, 1000);\n", "workflow/lib/x.mjs", rule), [], "a one-shot timeout ends by itself");
});

test("effect-needs-cleanup: an effect that starts a timer, listener or controller returns a cleanup", async () => {
  const rule = "apm/effect-needs-cleanup";
  const file = "client/Agents.tsx";
  const head = 'import { useEffect } from "react";\n';
  const bad = {
    timer: `${head}export function A() {\n  useEffect(() => {\n    setTimeout(() => 1, 10);\n  }, []);\n  return null;\n}\n`,
    listener: `${head}export function A() {\n  useEffect(() => {\n    window.addEventListener("resize", () => 1);\n  }, []);\n  return null;\n}\n`,
    controller: `${head}export function A() {\n  useEffect(() => {\n    const c = new AbortController();\n    void fetch("/x", { signal: c.signal });\n  }, []);\n  return null;\n}\n`,
    "return only inside a nested function": `${head}export function A() {\n  useEffect(() => {\n    const t = setInterval(() => {\n      return 1;\n    }, 10);\n    void t;\n  }, []);\n  return null;\n}\n`,
  };
  for (const [name, code] of Object.entries(bad)) assert.equal((await hits(code, file, rule)).length, 1, name);

  const ok = {
    cleanup: `${head}export function A() {\n  useEffect(() => {\n    const t = setInterval(() => 1, 10);\n    return () => clearInterval(t);\n  }, []);\n  return null;\n}\n`,
    "concise body": `${head}declare const subscribe: (f: () => void) => () => void;\nexport function A() {\n  useEffect(() => subscribe(() => 1), []);\n  return null;\n}\n`,
    "nothing started": `${head}export function A() {\n  useEffect(() => {\n    document.title = "x";\n  }, []);\n  return null;\n}\n`,
  };
  for (const [name, code] of Object.entries(ok)) assert.deepEqual(await hits(code, file, rule), [], name);
});

test("effect-needs-deps: an effect with no dependency array fails, except inside useLatest", async () => {
  const rule = "apm/effect-needs-deps";
  const file = "client/Agents.tsx";
  const head = 'import { useEffect, useLayoutEffect, useRef } from "react";\n';
  const bad = {
    useEffect: `${head}export function A() {\n  useEffect(() => { document.title = "x"; });\n  return null;\n}\n`,
    useLayoutEffect: `${head}export function A() {\n  useLayoutEffect(() => { document.title = "x"; });\n  return null;\n}\n`,
    "member call": `import * as React from "react";\nexport function A() {\n  React.useEffect(() => { document.title = "x"; });\n  return null;\n}\n`,
    "literal undefined": `${head}export function A() {\n  useEffect(() => { document.title = "x"; }, undefined);\n  return null;\n}\n`,
    "another hook": `${head}export function useOther(v: number) {\n  const r = useRef(v);\n  useLayoutEffect(() => { r.current = v; });\n  return r;\n}\n`,
  };
  for (const [name, code] of Object.entries(bad)) assert.equal((await hits(code, file, rule)).length, 1, name);

  const ok = {
    "dependency array": `${head}export function A() {\n  useEffect(() => { document.title = "x"; }, []);\n  return null;\n}\n`,
    "layout effect with deps": `${head}export function A(p: { v: number }) {\n  useLayoutEffect(() => { document.title = String(p.v); }, [p.v]);\n  return null;\n}\n`,
    useLatest: `${head}export function useLatest<T>(value: T) {\n  const ref = useRef(value);\n  useLayoutEffect(() => { ref.current = value; });\n  return ref;\n}\n`,
  };
  for (const [name, code] of Object.entries(ok)) assert.deepEqual(await hits(code, file, rule), [], name);
  assert.deepEqual(await hits(bad.useEffect, "server/x.mjs", rule), [], "only client code is in scope");
});

test("no-fallback-catch: a .catch that only returns null, undefined, [] or {} fails in runtime code", async () => {
  const rule = "apm/no-fallback-catch";
  const file = "server/x.mjs";
  const bad = [
    "p.catch(() => null)",
    "p.catch(() => undefined)",
    "p.catch(() => void 0)",
    "p.catch(() => [])",
    "p.catch(() => ({}))",
    "p.catch((e) => null)",
    "p.catch(() => { return null; })",
    "p.catch(function () { return []; })",
    "p.catch(() => { return; })",
    "p.catch(function () { return; })",
  ];
  for (const call of bad) assert.equal((await hits(`export const r = ${call};\n`, file, rule)).length, 1, call);
  // Type assertions only change the type: the fallback is still silent. A TypeScript file must exist for the project service.
  for (const call of ["p.catch(() => [] as string[])", "p.catch(() => ({}) as Record<string, string>)", "p.catch(() => null as string | null)", "p.catch(() => null satisfies string | null)", "p.catch(() => <string[]>[])"]) {
    assert.equal((await hits(`export const r = ${call};\n`, "server/gh.ts", rule)).length, 1, call);
  }

  const ok = [
    'p.catch((e) => { ignore("why", e); return null; })',
    "p.catch(handler)",
    "p.catch((e) => { log(e); return null; })",
    "p.catch((e) => rethrow(e))",
    "p.catch((e) => void log(e))",
    "p.catch(() => false)",
    "p.catch(() => null, extra)",
  ];
  for (const call of ok) assert.deepEqual(await hits(`export const r = ${call};\n`, file, rule), [], call);
  for (const out of ["test/x.mjs", "scripts/x.mjs"]) {
    assert.deepEqual(await hits("export const r = p.catch(() => null);\n", out, rule), [], `${out} is out of scope`);
  }
});

test("flat control flow: no else after return, no lonely if", async () => {
  const elseReturn = "export const f = (a) => {\n  if (a) {\n    return 1;\n  } else {\n    return 2;\n  }\n};\n";
  assert.equal((await hits(elseReturn, "workflow/lib/x.mjs", "no-else-return")).length, 1);
  const lonely = "export const f = (a, b) => {\n  if (a) {\n    return 1;\n  }\n  // eslint-disable-next-line no-else-return -- the next rule is the one under test\n  else {\n    if (b) return 2;\n  }\n  return 3;\n};\n";
  assert.equal((await hits(lonely, "workflow/lib/x.mjs", "no-lonely-if")).length, 1);
});

test("function size: depth over 4, nested ternary and more than 5 parameters fail in source, not in tests", async () => {
  const deep = "export const f = (a) => {\n  if (a) { if (a) { if (a) { if (a) { if (a) return 1; } } } }\n  return 0;\n};\n";
  assert.equal((await hits(deep, "workflow/lib/x.mjs", "max-depth")).length, 1);
  const ternary = "export const f = (a, b) => (a ? 1 : b ? 2 : 3);\n";
  assert.equal((await hits(ternary, "shared/x.mjs", "no-nested-ternary")).length, 1);
  const params = "export const f = (a, b, c, d, e, g) => a + b + c + d + e + g;\n";
  assert.equal((await hits(params, "workflow/lib/x.mjs", "max-params")).length, 1);
  const branches = `export const f = (a) => {\n${Array.from({ length: 21 }, (_, i) => `  if (a === ${i}) return ${i};`).join("\n")}\n  return -1;\n};\n`;
  assert.equal((await hits(branches, "workflow/lib/x.mjs", "complexity")).length, 1);
  for (const rule of ["max-depth", "no-nested-ternary", "max-params"]) {
    assert.deepEqual(await hits(deep + ternary.replace("f =", "g =") + params.replace("f =", "h ="), "test/x.mjs", rule), [], `${rule} in test/`);
  }
});

test("no-inline-first-line: split on one newline then index 0 or at(0) fails; a two-argument split and a file in test/ pass", async () => {
  const rule = "apm/no-inline-first-line";
  assert.equal((await hits('export const f = (s) => s.trim().split("\\n")[0];\n', "workflow/lib/x.mjs", rule)).length, 1);
  assert.equal((await hits('export const f = (s) => String(s ?? "").split("\\n").at(0);\n', "server/apm.ts", rule)).length, 1);
  assert.equal((await hits("export const f = (s) => s.split(/\\r?\\n/)[0];\n", "workflow/lib/x.mjs", rule)).length, 1, "regex \\r?\\n");
  assert.equal((await hits("export const f = (s) => s.split(/\\n/)[0];\n", "workflow/lib/x.mjs", rule)).length, 1, "regex \\n");
  assert.deepEqual(await hits("export const f = (s) => s.split(/\\s+/)[0];\n", "workflow/lib/x.mjs", rule), [], "another regex");
  assert.deepEqual(await hits('export const f = (s) => s.split("\\n", 1)[0];\n', "workflow/lib/x.mjs", rule), [], "marker line form");
  assert.deepEqual(await hits('export const f = (s) => s.split("\\n")[1];\n', "workflow/lib/x.mjs", rule), [], "second line");
  assert.deepEqual(await hits('export const f = (s) => s.split(",")[0];\n', "workflow/lib/x.mjs", rule), [], "another separator");
  assert.deepEqual(await hits('export const f = (s) => s.split("\\n")[0];\n', "test/x.mjs", rule), [], "test/ is out of scope");
  assert.deepEqual(await hits('export const f = (s) => s.split("\\n")[0];\n', "shared/helpers.mjs", rule), [], "the helper itself");
});

test("no-inline-short-sha: slice(0, 7|12) of a commit-named value fails; a digest, an array and other lengths pass", async () => {
  const rule = "apm/no-inline-short-sha";
  for (const code of [
    "export const f = (sha) => sha.slice(0, 7);",
    "export const f = (pr) => pr.headRefOid.slice(0, 12);",
    'export const f = (c) => String(c.commit ?? "").slice(0, 7);',
    'export const f = (c) => (c.headSha || "").slice(0, 7);',
    "export const f = (c) => c?.revision?.slice(0, 7);",
    "export const f = (pr) => (pr && pr.headRefOid).slice(0, 7);",
    "export const f = (o, pr) => (o || pr.head).slice(0, 7);",
    "export const f = (c) => c.commit_sha.slice(0, 12);",
  ]) {
    assert.equal((await hits(`${code}\n`, "workflow/lib/engine/x.mjs", rule)).length, 1, code);
  }
  for (const code of [
    'export const f = (h) => h.update("x").digest("hex").slice(0, 12);',
    "export const f = (items) => items.slice(0, 7);",
    "export const f = (runId) => runId.slice(0, 12);",
    "export const f = (sha) => sha.slice(0, 8);",
    "export const f = (sha) => sha.slice(1, 7);",
    "export const f = (commits) => commits.slice(0, 7);",
    "export const f = (revisions) => revisions.slice(0, 12);",
    "export const f = (heads) => heads.slice(0, 7);",
    "export const f = (headers) => headers.slice(0, 7);",
    "export const f = (repoId) => repoId.slice(0, 12);",
    "export const f = (shared) => shared.slice(0, 7);",
    "export const f = (sha256) => sha256.slice(0, 12);",
  ]) {
    assert.deepEqual(await hits(`${code}\n`, "workflow/lib/engine/x.mjs", rule), [], code);
  }
  assert.equal((await hits("export const f = (pr: { head: string }) => (pr.head as string).slice(0, 7);\n", "server/apm.ts", rule)).length, 1, "as cast");
  assert.deepEqual(await hits("export const f = (sha) => sha.slice(0, 7);\n", "test/x.mjs", rule), [], "test/ is out of scope");
});

test("no-inline-same-name: two lowered sides fail; one lowered side and helper file pass", async () => {
  const rule = "apm/no-inline-same-name";
  for (const code of [
    "export const f = (a, b) => a.toLowerCase() === b.toLowerCase();",
    "export const f = (a, b) => a.toLowerCase() !== b.toLowerCase();",
    "export const f = (a, b) => a.toLowerCase() == b.toLowerCase();",
    "export const f = (a, b) => a.toLowerCase() != b.toLowerCase();",
    "export const f = (a, b) => a?.toLowerCase() === b.toLowerCase();",
    "export const f = (a, b) => a.x.toLowerCase() === b?.y?.toLowerCase();",
  ]) {
    assert.equal((await hits(`${code}\n`, "workflow/lib/x.mjs", rule)).length, 1, code);
  }
  for (const code of [
    "export const f = (body, cmd) => body.trim().toLowerCase() === cmd;",
    "export const f = (a) => a.toLowerCase() === 'x';",
    "export const f = (a, b) => a.toUpperCase() === b.toUpperCase();",
    "export const f = (a, b) => a.toLowerCase(1) === b.toLowerCase(1);",
    "export const f = (a, b) => a.toLowerCase() < b.toLowerCase();",
  ]) {
    assert.deepEqual(await hits(`${code}\n`, "workflow/lib/x.mjs", rule), [], code);
  }
  assert.deepEqual(await hits("export const f = (a, b) => a.toLowerCase() === b.toLowerCase();\n", "shared/helpers.mjs", rule), [], "the helper itself");
});

test("no-inline-label-names: a map that returns only the label name fails; other maps and the helper file pass", async () => {
  const rule = "apm/no-inline-label-names";
  for (const code of [
    "export const f = (i) => i.labels.map((l) => l.name);",
    "export const f = (i) => i?.labels?.map((l) => l?.name);",
    "export const f = (i) => (i.labels || []).map((l) => l.name);",
    "export const f = (i) => (i?.labels ?? []).map((l) => l.name ?? l);",
    'export const f = (i) => i.labels.map((l) => (typeof l === "string" ? l : l.name));',
    'export const f = (i) => (i.labels || []).map((l) => (typeof l === "string" ? l : l?.name));',
    "export const f = (i) => i.labels.map(function (l) { return l.name; });",
  ]) {
    assert.equal((await hits(`${code}\n`, "workflow/lib/x.mjs", rule)).length, 1, code);
  }
  for (const code of [
    "export const f = (c) => c.labels.map((l) => [l.name, l.group]);",
    "export const f = (c) => c.labels.map((l) => ({ name: l.name }));",
    "export const f = (c) => c.labels.map((l) => l.color);",
    "export const f = (labels) => labels.map((l) => l.name);",
    "export const f = (c) => c.items.map((l) => l.name);",
    "export const f = (c) => c.labels.filter((l) => l.name);",
  ]) {
    assert.deepEqual(await hits(`${code}\n`, "workflow/lib/x.mjs", rule), [], code);
  }
  assert.deepEqual(await hits("export const f = (i) => i.labels.map((l) => l.name);\n", "shared/queue-order.mjs", rule), [], "the helper itself");
});

test("no-inline-utc-day:toISOString().slice(0, 10) fails; other slices pass", async () => {
  const rule = "apm/no-inline-utc-day";
  assert.equal((await hits("export const f = (d) => d.toISOString().slice(0, 10);\n", "shared/x.mjs", rule)).length, 1);
  assert.equal((await hits("export const f = (t) => new Date(t).toISOString().slice(0, 10);\n", "client/format.ts", rule)).length, 1);
  assert.deepEqual(await hits("export const f = (d) => d.toISOString().slice(0, 16);\n", "shared/x.mjs", rule), [], "minute precision");
  assert.deepEqual(await hits("export const f = (d) => d.toISOString();\n", "shared/x.mjs", rule), []);
  assert.deepEqual(await hits("export const f = (s) => s.slice(0, 10);\n", "shared/x.mjs", rule), [], "not an ISO string");
});
