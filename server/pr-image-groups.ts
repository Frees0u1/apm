// The groups of the PR body images (docs/design/pr-images-grouping.md §1): each readable table is a group, and the other
// images form loose groups under their section label. The body is the PR author's text: the pass reads it once, line by
// line, and every regular expression reads one bounded part that cannot overlap the next try, so the time stays linear.
// Structure comes from the body with its code blanked (same positions). Label text comes from the body itself.
// `index` and the order of imagesOf never change.
import { scanImages } from "./pr-images.ts";

type Group = { id: number; label: string | null; table: boolean };
type Scanned = ReturnType<typeof scanImages>["images"][number];
type Cell = { row: number; column: number };
type GroupedImage =Omit<Scanned, "at"> & { group: Group; column?: string | null; row?: string | null; cell?: Cell };

// A span [start, end) of the body. A table: its span, its section label, its header cells (null for an HTML table with no
// <th> row) and its data rows.
type Span = { start: number; end: number };
type Table = Span & { label: string | null; header: Span[] | null; rows: Span[][] };
type Line = { text: string; raw: string; start: number };

const MAX_COLUMNS = 50;
const MAX_ROWS = 500;
const MAX_CELL = 4000;
const MAX_LABEL = 80;

// The label text of a part of the body: no images, links as their text, no tags or emphasis marks, one line, at most 80
// characters, or null when nothing is left.
function clean(part: string): string | null {
  const out = part.slice(0, 2000)
    .replace(/!\[[^[\]\n]{0,1000}\]\([^()\n]{0,2000}\)/g, " ")
    .replace(/\[([^[\]\n]{0,1000})\]\([^()\n]{0,2000}\)/g, "$1")
    .replace(/<[^<>\n]{0,2000}>/g, " ")
    .replace(/\*\*|__|`|~~/g, "")
    .replace(/&amp;/gi, "&").replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ").trim();
  return out ? out.slice(0, MAX_LABEL).trim() : null;
}

// The cells of a pipe row as spans of `line`. An escaped `\|` is no separator. A leading and a trailing pipe open and close
// the row. Null when the line has no separator.
function pipeCells(line: string): Span[] | null {
  const bars: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") bars.push(i);
  }
  if (!bars.length) return null;
  const first = line.length - line.trimStart().length, last = line.trimEnd().length - 1;
  const inner = bars.filter((b) => b !== first && b !== last);
  const cuts = [bars[0] === first ? first : -1, ...inner, bars[bars.length - 1] === last ? last : line.length];
  const cells: Span[] = [];
  for (let k = 0; k + 1 < cuts.length; k++) cells.push({ start: cuts[k]! + 1, end: cuts[k + 1]! });
  return cells;
}

const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const isDelimiter = (line: string, cells: Span[]) => cells.every((c) => /^\s*:?-+:?\s*$/.test(line.slice(c.start, c.end)));
// A line that ends a pipe table: blank (a code fence is blank too), or the start of a heading, a quote or a list item.
const startsBlock = (line: string) => !line.trim() || /^ {0,3}(?:#{1,6}(?:\s|$)|>)/.test(line) || LIST_ITEM.test(line);
// A table in a quote or a list item, or an indented one, is not read: its images stay loose.
const nested = (line: string, inList: boolean) => /^(?: {4}|\t)|^ {0,3}>/.test(line) || LIST_ITEM.test(line) || (inList && /^\s/.test(line));

// A pipe table that starts at line `i`, or null when no table starts there. `table` is null for a table the pass cannot
// read. `next` is its first line after it.
function pipeTable(lines: Line[], i: number, label: string | null, inList: boolean): { table: Table | null; next: number } | null {
  const head = lines[i]!, delim = lines[i + 1];
  const header = pipeCells(head.text);
  const marks = header && delim ? pipeCells(delim.text) : null;
  if (!header || !marks || marks.length !== header.length || !isDelimiter(delim!.text, marks)) return null;
  let readable = header.length <= MAX_COLUMNS && !nested(head.text, inList);
  const rows: Span[][] = [];
  let next = i + 2;
  for (; next < lines.length && !startsBlock(lines[next]!.text); next++) {
    const line = lines[next]!;
    const cells = pipeCells(line.text) ?? [{ start: 0, end: line.text.length }];
    if (cells.length > header.length || rows.length >= MAX_ROWS || cells.some((c) => c.end - c.start > MAX_CELL)) readable = false;
    rows.push(cells.map((c) => ({ start: line.start + c.start, end: line.start + c.end })));
  }
  const tail = lines[next - 1]!;
  const span = { start: head.start, end: tail.start + tail.text.length };
  const at = (c: Span) => ({ start: head.start + c.start, end: head.start + c.end });
  return { table: readable ? { ...span, label, header: header.map(at), rows } : null, next };
}

// The offset after the `</table>` that closes the `<table` at `from` (-1 when none closes it), and whether a table sits inside it.
function tableEnd(text: string, from: number): { end: number; nested: boolean } {
  const tags = /<(\/?)table\b[^<>]{0,2000}>/gi;
  tags.lastIndex = from;
  let depth = 0, nested = false;
  for (let m = tags.exec(text); m; m = tags.exec(text)) {
    depth += m[1] ? -1 : 1;
    if (depth > 1) nested = true;
    if (depth === 0) return { end: m.index + m[0].length, nested };
  }
  return { end: -1, nested };
}

// The rows of the HTML table in [from, end), each with its cell spans and whether it has a <th> cell. Null when the pass
// cannot read them: a cell outside a row, or merged cells.
function htmlRows(text: string, from: number, end: number): { cells: Span[]; th: boolean }[] | null {
  const rows: { cells: Span[]; th: boolean }[] = [];
  let open = -1, readable = true;
  const tag = /<(\/?)(tr|td|th|table)\b([^<>]{0,2000})>/gi;
  tag.lastIndex = from;
  for (let m = tag.exec(text); m && m.index < end; m = tag.exec(text)) {
    const [whole, slash, name, attrs] = m;
    const row = rows[rows.length - 1];
    if (open >= 0) {
      if (row) row.cells.push({ start: open, end: m.index }); else readable = false;
      open = -1;
    }
    const kind = slash ? "" : name!.toLowerCase();
    if (kind === "tr") rows.push({ cells: [], th: false });
    else if (kind === "td" || kind === "th") {
      if (/\b(?:colspan|rowspan)\s*=/i.test(attrs!)) readable = false;
      if (kind === "th" && row) row.th = true;
      open = m.index + whole!.length;
    }
  }
  return readable ? rows : null;
}

// An HTML table whose `<table` tag starts at offset `from`: the table (null when the pass cannot read it: nested, not
// closed, merged cells, too large) and the offset after its `</table>`.
function htmlTable(text: string, from: number, label: string | null): { table: Table | null; end: number } {
  const { end, nested } = tableEnd(text, from);
  if (end < 0) return { table: null, end: text.length };
  const rows = nested ? null : htmlRows(text, from, end);
  if (!rows) return { table: null, end };
  const header = rows[0]?.th ? rows[0].cells : null;
  const data = (header ? rows.slice(1) : rows).map((r) => r.cells);
  const width = header?.length ?? data.reduce((w, r) => Math.max(w, r.length), 0);
  const fits = width <= MAX_COLUMNS && data.length <= MAX_ROWS && data.every((r) => r.length <= width && r.every((c) => c.end - c.start <= MAX_CELL));
  return { table: fits ? { start: from, end, label, header, rows: data } : null, end };
}

function linesOf(body: string, text: string): Line[] {
  const lines: Line[] = [];
  for (let start = 0; start <= text.length;) {
    const nl = text.indexOf("\n", start);
    const stop = nl < 0 ? text.length : nl;
    lines.push({ text: text.slice(start, stop), raw: body.slice(start, stop), start });
    start = stop + 1;
  }
  return lines;
}

// The readable tables and the section label changes of the body, in body order. A label is an ATX heading. A bold lead
// paragraph or a <summary> below it joins it with " · ".
function structure(body: string, text: string): { tables: Table[]; labels: { at: number; label: string | null }[] } {
  const lines = linesOf(body, text);
  const tables: Table[] = [];
  const labels: { at: number; label: string | null }[] = [];
  let heading: string | null = null, label: string | null = null, paragraphStart = true, inList = false;
  const set = (at: number, next: string | null) => { label = next; labels.push({ at, label }); };
  // A `</details>` in lines [from, to) ends its <summary> label: the heading label applies again after it.
  const closeDetails = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      const end = /<\/details\s*>/i.exec(lines[k]!.text);
      if (end && label !== heading) set(lines[k]!.start + end.index, heading);
    }
  };
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (LIST_ITEM.test(line.text)) inList = true;
    else if (/^\S/.test(line.text)) inList = false;
    const h = line.text.trim() ? /^ {0,3}#{1,6}[ \t]+(.{0,2000})$/.exec(line.raw) : null;
    if (h) {
      heading = clean(h[1]!.replace(/[ \t]#+[ \t]*$/, ""));
      set(line.start, heading);
      paragraphStart = true; i++; continue;
    }
    const lead = paragraphStart ? /^ {0,3}(?:\*\*([^*\n]{1,200})\*\*|__([^_\n]{1,200})__)/.exec(line.raw) : null;
    const summary = /<summary\b[^<>]{0,200}>([^<\n]{1,300})<\/summary>/i.exec(line.raw);
    const sub = clean((lead && (lead[1] ?? lead[2])) ?? summary?.[1] ?? "");
    if (sub) set(line.start, heading ? `${heading} · ${sub}` : sub);
    const pipe = pipeTable(lines, i, label, inList);
    if (pipe) {
      if (pipe.table) tables.push(pipe.table);
      closeDetails(i, pipe.next);
      i = pipe.next; paragraphStart = true; continue;
    }
    const open = /<table\b/i.exec(line.text);
    if (open) {
      const html = htmlTable(text, line.start + open.index, label);
      if (html.table) tables.push(html.table);
      const first = i;
      while (i < lines.length && lines[i]!.start + lines[i]!.text.length < html.end) i++;
      i++; paragraphStart = true;
      closeDetails(first, Math.min(i, lines.length));
      continue;
    }
    closeDetails(i, i + 1);
    paragraphStart = !line.text.trim();
    i++;
  }
  return { tables, labels };
}

// Where each image sits, in one pass in body order: a data cell of a table, or outside with the section label at its offset.
type Place = { table: number; cell: Cell | null; label: string | null };
function places(images: Scanned[], tables: Table[], labels: { at: number; label: string | null }[]): Place[] {
  let t = 0, r = 0, l = -1;
  return images.map(({ at }) => {
    while (l + 1 < labels.length && labels[l + 1]!.at <= at) l++;
    while (t < tables.length && tables[t]!.end <= at) { t++; r = 0; }
    const table = tables[t];
    if (table && table.start <= at) {
      const rowEnd = (k: number) => table.rows[k]!.at(-1)?.end ?? -1;
      while (r < table.rows.length && rowEnd(r) <= at) r++;
      const column = r < table.rows.length ? table.rows[r]!.findIndex((s) => s.start <= at && at < s.end) : -1;
      if (column >= 0) return { table: t, cell: { row: r, column }, label: null };
    }
    return { table: -1, cell: null, label: l >= 0 ? labels[l]!.label : null };
  });
}

// Every image of the body, in body order, with its group. A table image also has its column and row labels and its cell.
// The first column of a table labels the rows when none of its cells holds an image.
export function groupedImagesOf(body: string, repo: string, number: number, branch?: string): GroupedImage[] {
  const { text, images } = scanImages(body, repo, number, branch);
  const { tables, labels } = structure(body, text);
  const where = places(images, tables, labels);
  const imageInFirst = new Set(where.filter((p) => p.cell?.column === 0).map((p) => p.table));
  const labelOf = (span: Span | undefined) => (span ? clean(body.slice(span.start, span.end)) : null);
  let id = -1, last = "";
  return images.map(({ at: _at, ...img }, k) => {
    const { table, cell, label } = where[k]!;
    const key = table >= 0 ? `t${table}` : `l${label ?? ""}`;
    if (key !== last) { id++; last = key; }
    if (!cell) return { ...img, group: { id, label, table: false } };
    const tb = tables[table]!;
    return {
      ...img, group: { id, label: tb.label, table: true }, cell,
      column: labelOf(tb.header?.[cell.column]),
      row: imageInFirst.has(table) ? null : labelOf(tb.rows[cell.row]![0]),
    };
  });
}
