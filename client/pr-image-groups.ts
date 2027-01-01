// Pure part of the grouped PR images (PrImages.tsx, ImageViewer.tsx; docs/design/pr-images-grouping.md): the groups, rows
// and cells that the section shows, from the places the server sends. No React, so node tests cover it.
// The section shows the images in body order: group after group, and in a table row after row, left to right. So the
// Previous and Next order of the viewer (body order) is the order on screen.
import type { Translate } from "./i18n";

type Place = {
  index: number;
  group?: { id: number; label: string | null; table: boolean };
  column?: string | null;
  row?: string | null;
  cell?: { row: number; column: number };
};
type Loose<I> = { kind: "loose"; id: number; label: string | null; images: I[] };
// `table` counts the table groups from 1, for the `Table <n>` label of a table with no section label. `columns` are the
// image columns only, in body order. Each row has one cell per column, and a cell can be empty or hold several images.
type Table<I> = {
  kind: "table"; id: number; label: string | null; table: number;
  columns: { label: string | null }[];
  rows: { label: string | null; cells: I[][] }[];
};
export type ImageGroup<I> = Loose<I> | Table<I>;

// The groups of `images`, in body order. An image without a place (an older server) puts all images in one unlabelled
// loose group: the flat list of before.
export function imageGroups<I extends Place>(images: readonly I[]): ImageGroup<I>[] {
  if (!images.every((i) => i.group)) return images.length ? [{ kind: "loose", id: 0, label: null, images: [...images] }] : [];
  const runs: { id: number; label: string | null; table: boolean; images: I[] }[] = [];
  for (const img of images) {
    const g = img.group!;
    const last = runs[runs.length - 1];
    if (last?.id === g.id) last.images.push(img);
    else runs.push({ id: g.id, label: g.label, table: g.table, images: [img] });
  }
  let tables = 0;
  return runs.map((run) => (run.table && run.images.every((i) => i.cell) ? tableOf(run, ++tables) : { kind: "loose", id: run.id, label: run.label, images: run.images }));
}

function tableOf<I extends Place>(run: { id: number; label: string | null; images: I[] }, table: number): Table<I> {
  const columns = [...new Set(run.images.map((i) => i.cell!.column))].sort((a, b) => a - b);
  const rows = new Map<number, { label: string | null; cells: I[][] }>();
  for (const img of run.images) {
    const { row, column } = img.cell!;
    let r = rows.get(row);
    if (!r) rows.set(row, (r = { label: img.row ?? null, cells: columns.map(() => []) }));
    r.cells[columns.indexOf(column)]!.push(img);
  }
  const label = (column: number) => run.images.find((i) => i.cell!.column === column && i.column)?.column ?? null;
  return { kind: "table", id: run.id, label: run.label, table, columns: columns.map((c) => ({ label: label(c) })), rows: [...rows.values()] };
}

// The label of a group: its section label, `Table <n>` for a table with none, or null for the unlabelled loose group.
export const groupLabel = (g: ImageGroup<unknown>, t: Translate): string | null =>
  g.label ?? (g.kind === "table" ? t("review.images.table", { n: g.table }) : null);

// The group of image `index`, or undefined.
export const groupOf = <I extends Place>(groups: readonly ImageGroup<I>[], index: number): ImageGroup<I> | undefined =>
  groups.find((g) => (g.kind === "loose" ? g.images : g.rows.flatMap((r) => r.cells.flat())).some((i) => i.index === index));

// The text that names an image for a screen reader: its column, its row and its group, then its caption when the caption
// adds text. Empty when there is nothing to say.
export function describeImage(img: { caption: string; column?: string | null; row?: string | null }, group: string | null): string {
  const parts = [img.column, img.row, group].filter((p): p is string => !!p);
  const caption = img.caption.trim();
  if (caption && !parts.includes(caption)) parts.push(caption);
  return parts.join(", ");
}
