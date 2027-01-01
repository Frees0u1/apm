// The PR body of the review sheet and its images, in body order (docs/design/pr-images-grouping.md). The default body has no
// table and no image text: image 2 is a link, image 3 fails with `access`. images-one-table has one
// Before and After table. images-tables has an image before any heading, two pipe tables, an HTML table and loose images.
// `w`, `h` and `hue` draw the fixture picture (imageAnswer); `fail` refuses it.
type FixtureImage = { caption: string; kind: "asset" | "link"; url: string; w: number; h: number; hue: number; fail?: "access" };
type Size = readonly [number, number];

const asset = (name: string, caption: string, [w, h]: Size, hue: number, fail?: "access"): FixtureImage =>
  ({ caption, kind: "asset", url: `https://github.com/acme/widgets/blob/pr-assets/pr-51/${name}.png?raw=true`, w, h, hue, ...(fail ? { fail } : {}) });
const link: FixtureImage = { caption: "Flow diagram", kind: "link", url: "https://example.com/flow.png", w: 0, h: 0, hue: 0 };
const denied = asset("private", "Private upload", [0, 0], 0, "access");
const PHONE: Size = [390, 844], WIDE: Size = [1280, 800];
const BEFORE = 215, AFTER = 150;
const slug = (v: string) => v.replace(/\s+/g, "-");
const pairRows = (size: string, dims: Size, views: string[]) => views.flatMap((v) => [
  asset(`before-${size}-${slug(v)}`, `Before ${v} · Review sheet images › Image thumbnail`, dims, BEFORE),
  asset(`after-${size}-${slug(v)}`, `After ${v} · Review sheet images › Image thumbnail`, dims, AFTER),
]);
const md = (img: FixtureImage) => `![${img.caption}](${img.url})`;
const tag = (img: FixtureImage) => `<img alt="${img.caption}" src="${img.url}">`;
const table = (imgs: FixtureImage[], views: string[]) =>
  ["| View | Before | After |", "|---|---|---|", ...views.map((v, i) => `| ${v} | ${md(imgs[2 * i]!)} | ${md(imgs[2 * i + 1]!)} |`)].join("\n");

// A group of the fixture body, with the place of each image as the server sends it. This code cannot import the server
// (a --ref build has no server/): test/pr-image-groups.test.ts checks these places against the server pass.
type Placed = { img: FixtureImage; column?: string | null; row?: string | null; cell?: { row: number; column: number } };
type FixtureGroup = { label: string | null; table: boolean; images: Placed[] };
const loose = (label: string | null, imgs: FixtureImage[]): FixtureGroup => ({ label, table: false, images: imgs.map((img) => ({ img })) });
// Two image columns after a label column. Images come in row order: each row gives the image of column 1, then of column 2.
const pairGroup = (label: string, imgs: FixtureImage[], rows: string[], columns: readonly [string, string]): FixtureGroup => ({
  label, table: true,
  images: imgs.map((img, k) => ({ img, column: columns[k % 2]!, row: rows[Math.floor(k / 2)]!, cell: { row: Math.floor(k / 2), column: 1 + (k % 2) } })),
});
const BEFORE_AFTER = ["Before", "After"] as const;

function imageSets() {
  const flat = [
    asset("before", "Before: the card in To review", [960, 600], 210), asset("after", "After: the card in Merge", [960, 600], 140),
    link, denied, asset("table", "Wide table after the excerpt", [1400, 520], 30),
  ];
  const paragraphs = Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1}. The card now stays in its new column after Approve, until the server's view has caught up with the action; a refusal puts it back. This is long on purpose so that the sheet has to scroll.`);
  const views1 = ["English light", "English dark", "zh-CN light"];
  const views2 = ["English light", "zh-CN dark"];
  const one = pairRows("phone", PHONE, views1);
  const phone = pairRows("phone", PHONE, views2);
  const wide = pairRows("wide", WIDE, ["English light"]);
  const overview = asset("overview", "Overview of the grouped section", WIDE, 265);
  const motion = ["00", "06"].flatMap((f) => [asset(`normal-${f}`, `Normal motion frame ${f}`, PHONE, 45), asset(`reduce-${f}`, `Reduced motion frame ${f}`, PHONE, 300)]);
  const htmlRow = (frame: string, a: FixtureImage, b: FixtureImage) => `<tr><td>${frame}</td><td>${tag(a)}</td><td>${tag(b)}</td></tr>`;
  return {
    // The default body keeps its text only, so the other review-sheet views do not change.
    "": { body: paragraphs.join("\n\n"), groups: [loose(null, flat)] },
    "images-one-table": {
      body: ["On a phone the Approve button now stays in view while the sheet scrolls.", "## Design comparison", table(one, views1), "Screenshots at abc5100."].join("\n\n"),
      groups: [pairGroup("Design comparison", one, views1, BEFORE_AFTER)],
    },
    "images-tables": {
      body: [
        "The Images section keeps the groups of the PR body.", md(overview),
        "## Design comparison", "**390 × 844** · Review sheet images › Image thumbnail", table(phone, views2),
        "**1280 × 800** · Review sheet images › Image thumbnail", table(wide, ["English light"]),
        "## Verification: motion",
        ["<table>", "<tr><th>Frame</th><th>Normal motion</th><th>Reduced motion</th></tr>", htmlRow("00", motion[0]!, motion[1]!), htmlRow("06", motion[2]!, motion[3]!), "</table>"].join("\n"),
        "## Notes", `${md(link)}\n${md(denied)}`,
      ].join("\n\n"),
      groups: [
        loose(null, [overview]),
        pairGroup("Design comparison · 390 × 844", phone, views2, BEFORE_AFTER),
        pairGroup("Design comparison · 1280 × 800", wide, ["English light"], BEFORE_AFTER),
        pairGroup("Verification: motion", motion, ["00", "06"], ["Normal motion", "Reduced motion"]),
        loose("Notes", [link, denied]),
      ],
    },
  } satisfies Record<string, { body: string; groups: FixtureGroup[] }>;
}

const SETS = imageSets();
// The body and the images of `scenario`, or the default set.
const imageSet = (scenario: string) => {
  const set = SETS[scenario as keyof typeof SETS] ?? SETS[""];
  const placed = set.groups.flatMap((g, id) => g.images.map((p) => ({ ...p, group: { id, label: g.label, table: g.table } })));
  return { body: set.body, placed, images: placed.map((p) => p.img) };
};

// The summary fields of the review sheet: the body and the images as the server sends them.
export const imageSummary = (scenario: string) => {
  const set = imageSet(scenario);
  return {
    body: set.body,
    images: set.placed.map(({ img: { caption, kind, url }, ...place }, index) => ({ index, caption, kind, url, ...place })),
  };
};

type Canvas = { width: number; height: number; getContext(t: "2d"): Record<string, unknown> | null; toDataURL(t: string): string };
type Ctx = Record<string, unknown> & { fillRect(...a: number[]): void; fillText(t: string, x: number, y: number): void };

// One image of the PR body (`apm.pr.image`). The bytes are drawn in the page on a canvas: no file and no network. An image
// with `fail` is refused, so the screenshots show the error state.
export function imageAnswer(scenario: string, index: number): unknown {
  const image = imageSet(scenario).images[index];
  if (image?.fail) return { ok: false, reason: image.fail };
  const { w, h, hue } = image && image.w > 0 ? image : { w: 960, h: 600, hue: 210 };
  // The default set keeps its old label. A table set shows the caption up to its first " · ".
  const label = scenario.startsWith("images-") && image ? image.caption.split(" · ")[0]! : `Fixture image ${index + 1} (${w} × ${h})`;
  const canvas = (globalThis as { document?: { createElement(t: "canvas"): Canvas } }).document?.createElement("canvas");
  const ctx = canvas?.getContext("2d") as Ctx | null | undefined;
  if (!canvas || !ctx) return { ok: false, reason: "failed" };
  canvas.width = w; canvas.height = h;
  ctx.fillStyle = `hsl(${hue} 45% 88%)`; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = `hsl(${hue} 45% 62%)`; ctx.fillRect(40, 40, w - 80, 70);
  const rows = h > w ? Math.floor((h - 150) / 90) : 4;
  for (let row = 0; row < rows; row++) { ctx.fillStyle = `hsl(${hue} 30% ${72 + (row % 4) * 4}%)`; ctx.fillRect(40, 150 + row * 90, w - 80, 64); }
  ctx.fillStyle = "#1f2933"; ctx.font = "28px sans-serif"; ctx.fillText(label, 56, 86);
  return { ok: true, mimeType: "image/png", data: canvas.toDataURL("image/png").replace(/^data:[^,]*,/, "") };
}
