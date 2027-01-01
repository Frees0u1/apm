# Review sheet images in the groups of the PR body

Design for #2797, accepted and built on the same PR. The Images section of the review sheet shows the images in the groups of the PR body. A maintainer can see which image is Before and which is After, and which view and state each image shows. The maintainer does not open GitHub for this.

Today, **Review sheet images** shows one flat wrap of 112 × 84 thumbnails in body order. The section drops the tables, the headings and the captions of the PR body.

## 1. How the server reads the groups

`imagesOf` in `server/pr-images.ts` keeps its output and its `index` values. A new pass (`groupedImagesOf` in `server/pr-image-groups.ts`) reads the same text: the body with its code blanked by `withoutCode`. The pass reads the body one line at a time to find the labels and the tables. Every regular expression has a length limit, as the current scans have. The body is untrusted text from the PR author.

The pass does not find the images again. It takes the images of the `imagesOf` scan (`scanImages`), each with its offset in the code-blanked text. It puts each image in its place by that offset: a table cell, or the loose group of its section. Thus an `<img>` tag over two lines counts once in both scans, and every image keeps its `index`.

The pass finds these parts:

1. **Section label.** The nearest section label above the image. A section label is one of these:
   - An ATX heading (`#` to `######`). The label is the heading text.
   - A paragraph that starts with bold text (`**390 × 844** · …`). The label is the bold text. It joins the heading above it with ` · `, for example `Design comparison · 390 × 844`.
   - The `<summary>` text of a `<details>` block. After the `</details>`, the heading label applies again.
   A new heading clears the bold label of the heading above it.
2. **Pipe table.** A header row with `|` cells, followed by a delimiter row (`|---|`). The table ends as in GitHub Flavored Markdown. The end is the first blank line, or a line that starts another block: a heading, a list, a quote or a fence.
3. **HTML table.** A `<table>` to its `</table>`. Rows are `<tr>`. The first row is the header row when it has a `<th>` cell. Else the table has no header row, and every row is a data row.
4. **Caption.** The alt text of each image. It stays the name of the image.

For each table:

- **Columns.** The header cell of a column is its column label. The pass removes Markdown marks, links and tags from the label and cuts it to 80 characters. An empty header cell gives no label.
- **Row labels.** The first column is the label column when none of its cells holds an image. Then the first cell of each row is the row label. Else the rows have no label.
- **Image columns.** Only columns that hold at least one image show in the section. A text column other than the label column does not show.
- **Group label.** The section label above the table. A table with no section label gets `Table <n>` (zh-CN: `表 <n>`). `<n>` counts the table groups with images, in body order. The client counts them, so the server sends `label: null` for such a table. Two tables under the same label get that label each. Their bold labels usually tell them apart.

An image outside any table goes to a **loose group** with its section label. Loose images before any section label form a group with no label, at the top.

- A table ends the current loose group. A loose image after the table starts a new loose group, also when its section label is the same. Thus the groups show in body order, and Previous and Next never jump back over a table.
- An image in a header row, or outside a data cell, is a loose image of the section. It goes to a loose group at its place in body order. An image in a header row thus shows in a loose group before its table. An image between two data rows splits the table: the rows before it and the rows after it show as two table groups.

The pass does not read these tables. Their images become loose images of their section:

- a table inside a list item or a block quote,
- an HTML table inside another table,
- a row that has more cells than the header (merged cells),
- a table that passes a limit: 50 columns, 500 rows or 4,000 characters in one cell.

No image is lost. The number of grouped images always equals the number of `imagesOf` images.

## 2. Data contract

`prImageSchema` in `shared/pr-image-rpc.ts` gets four optional fields. `index`, `caption`, `kind` and `url` do not change.

| Field | Type | Meaning |
|---|---|---|
| `group` | `{ id: number; label: string \| null; table: boolean }` | The group of the image. `id` counts the groups in body order. `label` is null for the unlabelled loose group. |
| `column` | `string \| null` | The column label of a table image. |
| `row` | `string \| null` | The row label of a table image. |
| `cell` | `{ row: number; column: number }` | The data row and the column of a table image, from 0. The client places the image by these numbers, so two rows with the same label, or with no label, stay two rows. |

An older server sends no group fields. The new client then shows one unlabelled loose group: the flat list of today, in body order. An older client drops the unknown fields and keeps its flat list. No config key, state, CLI flag, marker or skill contract changes.

## 3. Layout

The groups show in body order below the **Images** title. Space separates the groups. The section adds no lines.

- **Group label.** `type.body` (13/18), weight 600, `foreground`, 8 px above its content. Groups are 16 px apart. The unlabelled loose group shows no label.
- **Loose group.** The wrap of today: 112 × 84 thumbnails, 8 px apart, cover fit. A link image stays a **Review sheet images › Image link** chip. A failed image keeps its error with Retry.
- **Table group.** One block per row.
  - **Row label.** `type.meta` (12/16), weight 500, `foreground`, one line with an ellipsis. 8 px above the row, 4 px to its cells. No row label when the table has no label column.
  - **Cell.** The column label, then the image box, 4 px apart. The column label is `type.caption` (11/14), weight 600, `foregroundMuted`, one line with an ellipsis. Every cell shows its column label. Thus Before and After stay named after the table header leaves the screen.
  - **Image box.** A **Review sheet images › Image thumbnail** at the full width of its cell. The box has a fixed height, a 1 px `border`, `surface1` fill and the `card` radius. The image uses contain fit, so the box shows the whole image. The fixed height keeps the rows still while images load.
  - **Empty cell.** A row with no image in a column shows a dashed `border` box with a muted `No image` (zh-CN: `无图片`). The pair stays aligned.
  - **Two images in one cell** stack in the cell, 4 px apart.

### Before and After on a phone and at wide width

| | Phone (compact, sheet content about 326 px) | Wide (sheet content about 526 px) |
|---|---|---|
| Columns | Side by side, equal width, 8 px gap | Side by side, equal width, 12 px gap, at most 320 px each |
| Image box height | 176 px | 200 px |
| Two columns | About 159 px per cell | About 257 px per cell |
| Three or more columns | Cells are at least 140 px wide. When they do not fit, the whole table scrolls sideways as one block. Rows stay aligned. | Three columns fit (about 167 px each). More columns scroll as on a phone. |

Before and After are always in one row, at the same box size. The eye moves across, not down. This is true at both widths, so the pair is comparable on a phone too. A tap opens the viewer for detail.

## 4. The image viewer

The viewer keeps its buttons, keys, gestures and zoom (non-goal). Only the top bar text and the order change.

- **Top bar, line 1.** For a table image: the column label in bold, a muted ` · `, then the row label. For example **After** · English dark. For a loose image: its caption, or `Image <n>` as today.
- **Top bar, line 2.** The group label and the position, for example `Design comparison · 390 × 844 · 4 of 11`. zh-CN uses the current position text: `4 / 11`. The unlabelled loose group shows the position only.
- **Accessible name of the picture.** The column, the row and the group label, then the caption when it adds text.
- **Previous and Next order.** Body order, over the `asset` images only, as today. Body order is the order on screen: group after group, and in a table row after row, left to right. In a Before and After table, Next goes from Before to After of the same row, then to Before of the next row. Thus Next and Previous flip the pair in place. `neighbor` and `viewable` in `client/image-viewer.ts` keep their order. Tests check it.

## 5. The three body cases

The screenshot fixtures (`scripts/screenshots/image-fixtures.ts`) have one body for each case:

| Case | Scenario | What the section shows |
|---|---|---|
| No table | default | One unlabelled loose group: the flat list of today, with the link chip and the failed image. |
| One table | `images-one-table` | One group, `Design comparison`, with three rows of Before and After. |
| Several tables | `images-tables` | A loose image at the top with no label. Two pipe tables under `Design comparison · 390 × 844` and `Design comparison · 1280 × 800`. One HTML table under `Verification: motion` with the columns Normal motion and Reduced motion. A loose group `Notes` with a link and a failed image. |

## 6. Names

The changed elements use the names of the [board feature map](../board-feature-map.md):

- **Review sheet images › Image thumbnail.** In a table group it fills its cell and shows the column label above it. In a loose group it does not change.
- **Review sheet images › Image link.** It does not change. It can sit in a table cell.
- **Image viewer › Viewer button.** The buttons do not change. Previous and Next follow the stated order.

The group label, the row label, the column label and the viewer context are text, not controls. The design adds no control, so `PROPOSED` in `scripts/feature-map/map.mjs` does not change.

## 7. Motion

The design adds no motion. Motion inventory with the `oil-motion-effect` skill:

| Trigger | Feedback | Reduced motion |
|---|---|---|
| Press an image box or a thumbnail | The shared `Press` scales to 0.97 and releases | No scale |
| Open or close the viewer | The viewer fades in and out as today | No fade |
| Previous or Next | The picture and the top bar text change at once | Same |
| Scroll a wide table sideways | Native scroll, no snap | Same |

## 8. The build

- `server/pr-images.ts`: `scanImages` gives each image with its offset. `imagesOf` uses it.
- `server/pr-image-groups.ts`: the group pass of section 1. `server/board.ts` sends its output in the summary.
- `shared/pr-image-rpc.ts`: the optional fields of section 2.
- `client/pr-image-groups.ts`: the groups, rows and cells from the fields, the group label and the accessible name. No React, so node tests cover it.
- `client/PrImages.tsx`: groups, rows, cells and the empty cell. `client/usePrImages.ts` keeps the `PrImage` type from the contract.
- `client/ImageViewer.tsx`: the top bar text and the accessible name.
- `client/i18n/pr-image-messages.ts` and the zh-CN messages: `Table <n>` and `No image`.
- `test/pr-images.test.ts` checks these cases:
  - table columns and rows, headings and bold labels,
  - images outside a table and an unreadable table,
  - unchanged `index` values and equal image counts,
  - a time limit on a long crafted body.
  - the fixture places against the pass.
- `test/image-viewer.test.ts`: the Previous and Next order over a table body, the groups and the flat list without fields.
- `docs/board.md`, `docs/board-feature-map.md` (from `scripts/feature-map/map.mjs`) and `docs/design.md`.
