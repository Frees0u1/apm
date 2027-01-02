// The PR body images and the pr-assets read. GitHub is a stub: no test reads the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GH_SIGNED_OUT, prImage, prSummary } from "../shared/contracts.ts";
import { assetPath, imagesOf, PR_IMAGE_MAX_BYTES, readPrImage, type PrImageDeps } from "../server/pr-images.ts";
import { groupedImagesOf } from "../server/pr-image-groups.ts";
import { imageSummary } from "../scripts/screenshots/image-fixtures.ts";
import { imageGroups } from "../client/pr-image-groups.ts";
import { viewable } from "../client/image-viewer.ts";

const REPO = "Acme/Widgets";
const asset = (file: string, n = 7) => `https://github.com/acme/widgets/blob/pr-assets/pr-${n}/${file}?raw=true`;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");

test("custom asset branch", async () => {
  const branch = "ci/pr-assets";
  const url = asset("a.png").replace("pr-assets", branch);
  const body = `![image](${url})`;
  assert.equal(assetPath(url, REPO, 7, branch), "a.png");
  assert.equal(groupedImagesOf(body, REPO, 7, branch)[0].kind, "asset");
  for (const invalid of [asset("a.png"), url.replace("acme", "other"), url.replace("pr-7", "pr-8"), url.replace("a.png", "../a.png"), url + "&x=1"]) {
    assert.equal(assetPath(invalid, REPO, 7, branch), null);
  }
  const result = await readPrImage({
    checkRepo: async () => {},
    readAssetBranch: async () => branch,
    readBody: async () => body,
    ghJson: async <T,>(args: string[]) => {
      assert.equal(args[1], `repos/${REPO}/contents/pr-7/a.png?ref=ci%2Fpr-assets`);
      return { type: "file", size: 16, encoding: "base64", content: PNG } as T;
    },
  }, { repo: REPO, number: 7, index: 0 });
  assert.equal(result.ok, true);
});

test("imagesOf lists every image of a long body in order, after the 1,500 character cut", () => {
  const body = `${"x".repeat(2000)}\n![One](${asset("a.png")})\n![Two](${asset("b.png")} "title")\n![Three](https://github.com/user-attachments/assets/abc)`;
  const images = imagesOf(body, REPO, 7);
  assert.deepEqual(images.map((i) => [i.index, i.caption, i.kind]), [[0, "One", "asset"], [1, "Two", "asset"], [2, "Three", "link"]]);
  assert.equal(images[1].url, asset("b.png"));
});

test("imagesOf reads reference-style and <img> images, and skips code", () => {
  const body = [
    "![Ref][r1] and ![Short][]",
    `<img alt="Tag" width="300" src="${asset("c.png")}">`,
    "```", `![Fenced](${asset("no.png")})`, "```",
    `\`![Inline](${asset("no2.png")})\``,
    "![Missing][nope]",
    `[r1]: ${asset("d.png")}`, `[short]: ${asset("e.png")}`,
  ].join("\n");
  assert.deepEqual(imagesOf(body, REPO, 7).map((i) => [i.caption, i.url]), [
    ["Ref", asset("d.png")], ["Short", asset("e.png")], ["Tag", asset("c.png")],
  ]);
});

// One untimed warm-up call, then the best of 3 timed calls: a cold JIT or a busy runner cannot fail the
// check, while a function that is slow on every run still does. It always makes all 3 timed calls.
const TIMED_RUNS = 3;
function bestMs(fn: () => void): number {
  fn();
  let best = Infinity;
  for (let i = 0; i < TIMED_RUNS; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

test("imagesOf stays fast on a body of unclosed images and long runs of blanks", () => {
  const body = `![a](x${" ".repeat(60_000)}\n![b](y\t${"\t ".repeat(20_000)}`;
  assert.deepEqual(imagesOf(body, REPO, 7), []);
  const ms = bestMs(() => { imagesOf(body, REPO, 7); });
  assert.ok(ms < 1000, `${ms} ms`);
});

// The time of a scan is judged by how it grows: a slow runner scales both timings alike.
// The small body is 1/16 of the full body. A linear scan takes about 16 times as long on the full body, and a
// quadratic scan about 256 times as long. A scan bound of 10000 characters or more (it is 1000 now) gives 70 times
// or more, so it fails too. The limit of 40 leaves 2.5 times margin above the linear value.
// The two sizes are timed in turn (one warm-up of each, then 3 pairs, best of each size), so a burst of load
// during the test slows both sizes and not only one of them.
const SMALL_DIVISOR = 16;
const MAX_GROWTH = 40;
// A loose ceiling on the full-size time, about 10 times the time on CI. Noise cannot reach it.
const FULL_CEILING_MS = 5000;
function growth(run: (repeats: number) => () => void, full: number): { ratio: number; whole: number } {
  const small = run(Math.floor(full / SMALL_DIVISOR));
  const large = run(full);
  small();
  large();
  let quarter = Infinity;
  let whole = Infinity;
  for (let i = 0; i < TIMED_RUNS; i++) {
    let t = performance.now();
    small();
    quarter = Math.min(quarter, performance.now() - t);
    t = performance.now();
    large();
    whole = Math.min(whole, performance.now() - t);
  }
  return { ratio: whole / Math.max(quarter, 0.1), whole };
}

test("imagesOf grows about linearly on crafted bodies of unclosed openers up to the body size limit", () => {
  // Each opener is [text, repeats at the 64 KiB limit]. 1/16 of the limit (4 KiB) is still above the 1000 character scan bound.
  const openers: [string, number][] = [["![", 32768], ["[\n", 32768], ["<img ", 13107], ["![a](", 13107], ["![a][", 13107], ["[a]: ", 13107], ['![a](x "', 8192]];
  for (const [text, full] of openers) {
    const { ratio, whole } = growth((n) => { const body = text.repeat(n); return () => { imagesOf(body, REPO, 7); }; }, full);
    assert.ok(ratio < MAX_GROWTH, `${ratio.toFixed(1)}x growth on ${JSON.stringify(text)}`);
    assert.ok(whole < FULL_CEILING_MS, `${whole} ms at the limit on ${JSON.stringify(text)}`);
  }
});

test("the growth check still fails a function that is quadratic in the body length", () => {
  const quadratic = (n: number) => {
    const body = "![".repeat(n);
    return () => {
      let hits = 0;
      // Every 4th start of the scan against every position: still quadratic in the body length.
      for (let i = 0; i < body.length; i += 4) for (let j = 0; j < body.length; j++) if (body.charCodeAt(i) === body.charCodeAt(j)) hits++;
      assert.ok(hits > 0);
    };
  };
  assert.ok(growth(quadratic, 8192).ratio >= MAX_GROWTH);
});

test("imagesOf still reads an image whose caption and tag are within the bounds", () => {
  const long = "c".repeat(900);
  const body = `![${long}](${asset("a.png")})\n<img ${'data-x="y" '.repeat(100)}src="${asset("b.png")}" alt="B">`;
  assert.deepEqual(imagesOf(body, REPO, 7).map((i) => [i.caption.length, i.kind]), [[900, "asset"], [1, "asset"]]);
});

test("an image that is not on pr-assets is a link (AC-6)", () => {
  const [i] = imagesOf("![x](https://github.com/user-attachments/assets/1)", REPO, 7);
  assert.equal(i.kind, "link");
});

test("assetPath accepts the one exact form, in any letter case of the repository", () => {
  assert.equal(assetPath(asset("shot-1_a.png"), "ACME/widgets", 7), "shot-1_a.png");
});

test("assetPath refuses everything else (AC-3)", () => {
  const ok = asset("a.png");
  const refused: [string, string][] = [
    ["other repository", "https://github.com/acme/other/blob/pr-assets/pr-7/a.png?raw=true"],
    ["other owner", "https://github.com/evil/widgets/blob/pr-assets/pr-7/a.png?raw=true"],
    ["other PR", asset("a.png", 8)],
    ["leading zero", "https://github.com/acme/widgets/blob/pr-assets/pr-07/a.png?raw=true"],
    ["other host", ok.replace("https://github.com", "https://example.com")],
    ["other scheme", ok.replace("https:", "http:")],
    ["subdomain host", ok.replace("github.com", "github.com.evil.io")],
    ["other branch", ok.replace("pr-assets", "main")],
    ["traversal", "https://github.com/acme/widgets/blob/pr-assets/pr-7/../a.png?raw=true"],
    ["dot-dot file", asset("..")],
    ["dot file", asset(".")],
    ["encoded slash", asset("..%2Fa.png")],
    ["encoded backslash", asset("..%5Ca.png")],
    ["encoded dots", asset("%2E%2E")],
    ["backslash", asset("..\\a.png")],
    ["extra segment", asset("sub/a.png")],
    ["no query", ok.replace("?raw=true", "")],
    ["other query", ok.replace("?raw=true", "?raw=true&x=1")],
    ["ref query", ok.replace("?raw=true", "?ref=main")],
    ["fragment", `${ok}#x`],
    ["trailing space", `${ok} `],
    ["empty file", asset("")],
  ];
  for (const [name, url] of refused) assert.equal(assetPath(url, REPO, 7), null, name);
});

type Calls = string[][];
function deps(over: { body?: string; entry?: unknown; blob?: unknown; fail?: (args: string[]) => Error | null; repos?: string[] } = {}): { d: PrImageDeps; calls: Calls } {
  const calls: Calls = [];
  const body = over.body ?? `![A](${asset("a.png")})\n![B](https://github.com/user-attachments/assets/1)`;
  const d: PrImageDeps = {
    checkRepo: async (r) => { if (!(over.repos ?? [REPO]).includes(r)) throw new Error("Not a board repository"); },
    readBody: async () => body,
    ghJson: async <T>(args: string[]) => {
      calls.push(args);
      const err = over.fail?.(args);
      if (err) throw err;
      if (args[1].includes("/git/blobs/")) return over.blob as T;
      return (over.entry ?? { type: "file", size: 16, sha: "a".repeat(40), encoding: "base64", content: `${PNG}\n` }) as T;
    },
  };
  return { d, calls };
}
const read = (d: PrImageDeps, index = 0, repo = REPO, number = 7) => readPrImage(d, { repo, number, index });

test("readPrImage serves the bytes of an asset image by index, with the path built from the validated parts (AC-2)", async () => {
  const { d, calls } = deps();
  assert.deepEqual(await read(d), { ok: true, mimeType: "image/png", data: PNG });
  assert.deepEqual(calls, [["api", `repos/${REPO}/contents/pr-7/a.png?ref=pr-assets`]]);
});

test("readPrImage refuses a repository the board does not list, before any read (AC-3)", async () => {
  const { d, calls } = deps();
  await assert.rejects(read(d, 0, "evil/other"), /Not a board repository/);
  assert.equal(calls.length, 0);
});

test("readPrImage refuses an index out of range, a bad index and a link, with no read (AC-3, AC-6)", async () => {
  const { d, calls } = deps();
  assert.deepEqual(await read(d, 2), { ok: false, reason: "missing" });
  assert.deepEqual(await read(d, -1), { ok: false, reason: "missing" });
  assert.deepEqual(await read(d, 1.5), { ok: false, reason: "missing" });
  assert.deepEqual(await read(d, 1), { ok: false, reason: "not-image" });
  assert.equal(calls.length, 0);
});

test("readPrImage never reads a URL of another PR, repository or branch in the body (AC-3)", async () => {
  const body = [asset("a.png", 8), "https://github.com/acme/other/blob/pr-assets/pr-7/a.png?raw=true", asset("..%2Fa.png")]
    .map((u, i) => `![${i}](${u})`).join("\n");
  const { d, calls } = deps({ body });
  for (const i of [0, 1, 2]) assert.deepEqual(await read(d, i), { ok: false, reason: "not-image" });
  assert.equal(calls.length, 0);
});

test("readPrImage checks the size before it downloads, and again after decoding (AC-4)", async () => {
  const big = deps({ entry: { type: "file", size: PR_IMAGE_MAX_BYTES + 1, content: PNG, encoding: "base64" } });
  assert.deepEqual(await read(big.d), { ok: false, reason: "too-large" });
  assert.equal(big.calls.length, 1);
  const lie = deps({ entry: { type: "file", size: 16, encoding: "base64", content: `iVBORw0KGg${"A".repeat(PR_IMAGE_MAX_BYTES * 2)}` } });
  assert.deepEqual(await read(lie.d), { ok: false, reason: "too-large" });
});

test("readPrImage reads a file over 1 MB through the blob API (AC-4)", async () => {
  const sha = "b".repeat(40);
  const { d, calls } = deps({ entry: { type: "file", size: 2_000_000, sha, content: "", encoding: "none" }, blob: { size: 2_000_000, encoding: "base64", content: PNG } });
  assert.deepEqual(await read(d), { ok: true, mimeType: "image/png", data: PNG });
  assert.deepEqual(calls[1], ["api", `repos/${REPO}/git/blobs/${sha}`]);
});

test("readPrImage refuses a blob over the cap and a bad sha (AC-4)", async () => {
  const sha = "b".repeat(40);
  const big = deps({ entry: { type: "file", size: 2_000_000, sha, content: "" }, blob: { size: PR_IMAGE_MAX_BYTES + 1, encoding: "base64", content: PNG } });
  assert.deepEqual(await read(big.d), { ok: false, reason: "too-large" });
  const bad = deps({ entry: { type: "file", size: 2_000_000, sha: "../x", content: "" } });
  assert.deepEqual(await read(bad.d), { ok: false, reason: "failed" });
  assert.equal(bad.calls.length, 1);
});

test("readPrImage refuses bytes that are not a PNG, JPEG, WebP or GIF (AC-4, AC-5)", async () => {
  const svg = Buffer.from("<svg onload=alert(1)></svg>").toString("base64");
  assert.deepEqual(await read(deps({ entry: { type: "file", size: 20, encoding: "base64", content: svg } }).d), { ok: false, reason: "not-image" });
  assert.deepEqual(await read(deps({ entry: { type: "file", size: 20, encoding: "base64", content: "not base64!" } }).d), { ok: false, reason: "not-image" });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString("base64");
  assert.deepEqual(await read(deps({ entry: { type: "file", size: 6, encoding: "base64", content: jpeg } }).d), { ok: true, mimeType: "image/jpeg", data: jpeg });
});

test("readPrImage gives each failure its own reason (AC-5)", async () => {
  const fails = (e: string) => read(deps({ fail: () => new Error(e) }).d);
  assert.deepEqual(await fails("gh: Not Found (HTTP 404)"), { ok: false, reason: "missing" });
  assert.deepEqual(await fails("gh: Resource not accessible (HTTP 403)"), { ok: false, reason: "access" });
  assert.deepEqual(await fails("gh: Bad credentials (HTTP 401)"), { ok: false, reason: "access" });
  assert.deepEqual(await fails(GH_SIGNED_OUT), { ok: false, reason: "access" });
  assert.deepEqual(await fails("socket hang up"), { ok: false, reason: "failed" });
  assert.deepEqual(await read(deps({ entry: [] }).d), { ok: false, reason: "missing" });
  assert.deepEqual(await read(deps({ entry: { type: "dir", size: 1 } }).d), { ok: false, reason: "missing" });
});

test("a failed read of the body is a reason, not a throw", async () => {
  const { d } = deps();
  d.readBody = async () => { throw new Error("gh: Not Found (HTTP 404)"); };
  assert.deepEqual(await read(d), { ok: false, reason: "missing" });
});

test("the summary contract accepts a payload without images, and the RPC output has both shapes (AC-8)", () => {
  const base = { headSha: "a", stats: { additions: 1, deletions: 1, changedFiles: 1 }, checks: [], files: [], verdict: null, body: "" };
  assert.deepEqual(prSummary.output.parse(base).images, []);
  const withImages = { ...base, images: [{ index: 0, caption: "c", kind: "asset", url: asset("a.png") }] };
  assert.equal(prSummary.output.parse(withImages).images.length, 1);
  assert.equal(prImage.output.safeParse({ ok: true, mimeType: "image/png", data: PNG }).success, true);
  assert.equal(prImage.output.safeParse({ ok: false, reason: "missing" }).success, true);
  assert.equal(prImage.output.safeParse({ ok: false, reason: "other" }).success, false);
  assert.equal(prImage.input.safeParse({ repo: REPO, number: 7, index: -1 }).success, false);
});

// The groups of the body images (docs/design/pr-images-grouping.md §1).
const img = (name: string) => `![${name}](${asset(`${name}.png`)})`;
const shape = (body: string) => groupedImagesOf(body, REPO, 7).map((i) => {
  const place = i.cell ? ` ${i.column ?? "-"}/${i.row ?? "-"} @${i.cell.row},${i.cell.column}` : "";
  return `${i.index} ${i.caption} g${i.group.id}:${i.group.label ?? "-"}${i.group.table ? " table" : ""}${place}`;
});

test("the summary sends the places of the grouped images, and an older payload without them still parses (AC-10)", () => {
  const base = { headSha: "a", stats: { additions: 1, deletions: 1, changedFiles: 1 }, checks: [], files: [], verdict: null, body: "" };
  const images = groupedImagesOf(`## A\n\n| x | Before |\n|---|---|\n| one | ${img("b")} |`, REPO, 7);
  assert.deepEqual(prSummary.output.parse({ ...base, images }).images, images);
  assert.equal(prSummary.output.parse({ ...base, images: [{ index: 0, caption: "c", kind: "asset", url: asset("a.png") }] }).images[0]!.group, undefined);
});

test("the screenshot fixtures carry the places that the server pass gives for their bodies", () => {
  for (const scenario of ["images-one-table", "images-tables"]) {
    const { body, images } = imageSummary(scenario);
    assert.deepEqual(groupedImagesOf(body, "acme/widgets", 51), images, scenario);
  }
});

test("a pipe table groups its images by column and row, under the heading and the bold lead paragraph (AC-9)", () => {
  const body = [
    img("intro"), "## Design comparison", img("loose"), "",
    "**390 × 844** · phone", "| View | Before | After |", "| :-- | --- | --: |", `| **English** light | ${img("b1")} | ${img("a1")} |`, `| zh-CN dark | | ${img("a2")} |`, "",
    "after the table", img("tail"),
    "### Plain ###", "| Before | After |", "|---|---|", `| ${img("b3")} | ${img("a3")} |`,
  ].join("\n");
  assert.deepEqual(shape(body), [
    "0 intro g0:-",
    "1 loose g1:Design comparison",
    "2 b1 g2:Design comparison · 390 × 844 table Before/English light @0,1",
    "3 a1 g2:Design comparison · 390 × 844 table After/English light @0,2",
    "4 a2 g2:Design comparison · 390 × 844 table After/zh-CN dark @1,2",
    "5 tail g3:Design comparison · 390 × 844",
    "6 b3 g4:Plain table Before/- @0,0",
    "7 a3 g4:Plain table After/- @0,1",
  ]);
});

test("an HTML table and a table with no section label are groups; two tables under one label stay two groups", () => {
  const body = [
    "| a | b |", "|---|---|", `| ${img("p1")} | ${img("p2")} |`, "",
    "<details><summary>Motion</summary>",
    "<table>", "<tr><th>Frame</th><th>Normal</th></tr>", `<tr><td>00</td><td>${img("n0")}</td></tr>`, `<tr><td>06</td><td><img alt="n6" src="${asset("n6.png")}"></td></tr>`, "</table>",
    "", "<table><tr><td>x</td><td>" + img("q1") + "</td></tr></table>", "</details>", img("after"),
    "## Logs", "<details><summary>Run</summary>", img("run"), "</details>", img("end"),
  ].join("\n");
  assert.deepEqual(shape(body), [
    "0 p1 g0:- table a/- @0,0",
    "1 p2 g0:- table b/- @0,1",
    "2 n0 g1:Motion table Normal/00 @0,1",
    "3 n6 g1:Motion table Normal/06 @1,1",
    "4 q1 g2:Motion table -/x @0,1",
    "5 after g3:-",
    "6 run g4:Logs · Run",
    "7 end g5:Logs",
  ]);
});

test("a table the pass cannot read gives loose images, and no image is lost or moved (AC-9)", () => {
  const unreadable = [
    ["- item", "  | a | b |", "  |---|---|", `  | x | ${img("list")} |`],
    ["> | a | b |", "> |---|---|", `> | x | ${img("quote")} |`],
    ["| a | b |", "|---|---|", `| x | ${img("wide")} | extra |`],
    ["<table><tr><td><table><tr><td>" + img("nested") + "</td></tr></table></td></tr></table>"],
    [`<table><tr><td colspan="2">${img("span")}</td></tr></table>`],
    [`| ${Array.from({ length: 51 }, (_, k) => `c${k}`).join(" | ")} |`, `|${"---|".repeat(51)}`, `| ${img("many")} |`],
    ["<table><tr><td>" + img("open")],
  ];
  for (const lines of unreadable) {
    const body = ["## S", ...lines].join("\n");
    const grouped = groupedImagesOf(body, REPO, 7);
    assert.deepEqual(grouped.map(({ group: _g, column: _c, row: _r, cell: _p, ...rest }) => rest), imagesOf(body, REPO, 7), lines[0]);
    assert.ok(grouped.every((i) => !i.group.table && i.group.label === "S" && !i.cell), lines[0]);
  }
});

test("the pass places the images of the imagesOf scan by offset, also an <img> tag over two lines", () => {
  const split = `<img alt="split"\n  src="${asset("split.png")}">`;
  const body = ["## S", `<table><tr><th>A</th><th>B</th></tr><tr><td>${split}</td><td>${img("b")}</td></tr></table>`, split].join("\n");
  assert.deepEqual(shape(body), ["0 split g0:S table A/- @0,0", "1 b g0:S table B/- @0,1", "2 split g1:S"]);
  assert.deepEqual(groupedImagesOf(body, REPO, 7).map((i) => i.index), imagesOf(body, REPO, 7).map((i) => i.index));
});

test("an image in a header row is a loose image before the table; an HTML table with no <th> row has data rows only", () => {
  assert.deepEqual(shape(["## S", `| A | ${img("head")} |`, "|---|---|", `| x | ${img("cell")} |`].join("\n")), [
    "0 head g0:S", "1 cell g1:S table -/x @0,1",
  ]);
  assert.deepEqual(shape(["## S", `<table><tr><td>x</td><td>${img("first")}</td></tr><tr><td>y</td><td>${img("second")}</td></tr></table>`].join("\n")), [
    "0 first g0:S table -/x @0,1", "1 second g0:S table -/y @1,1",
  ]);
  // An image between two data rows (outside a cell) splits the table into two groups, in body order.
  assert.deepEqual(shape(["## S", `<table><tr><td>x</td><td>${img("one")}</td></tr>${img("out")}<tr><td>y</td><td>${img("two")}</td></tr></table>`].join("\n")), [
    "0 one g0:S table -/x @0,1", "1 out g1:S", "2 two g2:S table -/y @1,1",
  ]);
});

test("a table ends the loose group: a loose image after it starts a new group with the same label, and Next keeps the screen order", () => {
  const body = ["## S", img("a"), "", "| V | Before |", "|---|---|", `| x | ${img("b")} |`, "", img("c")].join("\n");
  assert.deepEqual(shape(body), ["0 a g0:S", "1 b g1:S table Before/x @0,1", "2 c g2:S"]);
  const images = groupedImagesOf(body, REPO, 7);
  const screen = imageGroups(images).flatMap((g) => (g.kind === "loose" ? g.images : g.rows.flatMap((r) => r.cells.flat())));
  assert.deepEqual(screen.map((i) => i.index), viewable(images));
});

test("the first column labels no rows when it holds an image, and code never starts a table", () => {
  assert.deepEqual(shape(["| A | B |", "|---|---|", `| ${img("a")} | ${img("b")} |`].join("\n")), [
    "0 a g0:- table A/- @0,0", "1 b g0:- table B/- @0,1",
  ]);
  assert.deepEqual(shape(["```", "| A | B |", "|---|---|", "```", `| x | ${img("c")} |`].join("\n")), ["0 c g0:-"]);
});

test("the grouping pass stays fast on crafted bodies at the body size limit", () => {
  const bodies = [
    "|".repeat(65536), "| a |\n|---|\n".repeat(5461), "| a | b |\n|---|---|\n" + "| x | y |\n".repeat(6553),
    "<table>".repeat(9362), "<tr><td>".repeat(8192), "<table><tr><td>".repeat(4369), "<td colspan=".repeat(5461),
    "# a\n".repeat(16384), "**a**\n\n".repeat(9362), "<summary>".repeat(7281), `</details${" ".repeat(50)}`.repeat(1100),"[a](".repeat(16384), `| ${"<".repeat(4000)} |\n|---|\n`.repeat(16),
    `| v | ${img("x")} |\n`.repeat(1500).replace(/^/, "| a | b |\n|---|---|\n"),
  ];
  for (const body of bodies) {
    const ms = bestMs(() => { groupedImagesOf(body, REPO, 7); });
    assert.ok(ms < 500, `${ms} ms on ${JSON.stringify(body.slice(0, 12))}`);
  }
});
