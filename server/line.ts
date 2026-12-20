// The Agents line's reads in the board server's own process (docs/design.md section 10.12.2). The engine writes the activity
// projection (`line/activity.json`, workflow/lib/engine/state/activity.mjs) at the end of each tick. This reader parses it
// once per file identity and folds it with the same pure fold the CLI uses (shared/line-history.mjs), so a refresh starts no
// CLI process. A missing, invalid or newer projection takes one `apm-flow engine line` call per identity (today's path).
// It serves the projection as of the last tick: it does not check the source files, because that check would fold the whole
// source on the plugin's event loop after each write. Dependencies are injected so test/board-line-reader.test.ts uses fakes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { stateBase, stateDirOf } from "./agents.ts";
import { lineAt, lineBrief, lineEvents, projectionSource, type LineProjection, type LineSource } from "../shared/line-history.mjs";

export type LineDeps = {
  // The repository's state directory on this host, or null.
  stateDir(repo: string): string | null;
  // The text of a file, or null when it is missing or unreadable.
  read(file: string): string | null;
  // The identity of a file (inode, size, modification time), or null when it is missing.
  identity(file: string): string | null;
  // `apm-flow engine line …` in the repository's checkout: the JSON it prints.
  cli(repo: string, args: string[]): Promise<unknown>;
  // The snapshot of open issues and PRs (`snapshot.json`), or null.
  snapshot(repo: string): ReturnType<NonNullable<LineSource["snapshot"]>>;
  log(message: string): void;
};

export type LineFilter = { since?: string; issue?: number; sinceMerge?: number };

const FILE = "line/activity.json";
const VERSION = 1;
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

// The parsed projection, or why it is not usable. Checks the format version and the checksum the engine wrote.
export function parseProjection(text: string): { cache: LineProjection } | { why: string } {
  let cache: unknown;
  try {
    cache = JSON.parse(text);
  } catch {
    return { why: "not JSON" };
  }
  if (!isObject(cache) || !isObject(cache.meta)) return { why: "no meta" };
  const { meta, runs, events, checksum } = cache;
  if (Number.isInteger(meta.v) && (meta.v as number) > VERSION) return { why: "newer format" };
  if (meta.v !== VERSION || !Array.isArray(runs) || !Array.isArray(events) || typeof checksum !== "string") return { why: "invalid" };
  if (digest(JSON.stringify({ meta, runs, events })) !== checksum) return { why: "bad checksum" };
  return { cache: cache as unknown as LineProjection };
}

type Entry = { id: string; source: LineSource | null };

export function createLineReader(deps: LineDeps) {
  const entries = new Map<string, Entry>();
  const fileOf = (repo: string) => {
    const dir = deps.stateDir(repo);
    return dir ? `${dir}/${FILE}` : null;
  };
  // The identity of the repository's projection file now, or null (no state directory or no file).
  const identityOf = (repo: string) => {
    const file = fileOf(repo);
    return file ? deps.identity(file) : null;
  };
  // The entry for the file's current identity: parsed once, then reused until the file changes.
  function entryOf(repo: string): Entry {
    const id = identityOf(repo) ?? "none";
    const hit = entries.get(repo);
    if (hit && hit.id === id) return hit;
    let source: LineSource | null = null;
    const file = fileOf(repo);
    const text = id === "none" || !file ? null : deps.read(file);
    if (text === null) {
      if (id !== "none") deps.log(`line ${repo}: ${FILE} is unreadable; reading through the CLI`);
    } else {
      const parsed = parseProjection(text);
      if ("cache" in parsed) {
        const base = projectionSource(parsed.cache);
        source = { ...base, snapshot: () => deps.snapshot(repo) };
      } else {
        deps.log(`line ${repo}: ${FILE} is ${parsed.why}; reading through the CLI`);
      }
    }
    const entry: Entry = { id, source };
    entries.set(repo, entry);
    return entry;
  }
  // The fallback: one CLI call per read. Its answer is not kept (a live read asks for a new time each time).
  const viaCli = (repo: string, args: string[]): Promise<unknown> => deps.cli(repo, args);

  return {
    // The identity of the projection now; the caller compares it with the last one it saw.
    identityOf,
    lineAt(repo: string, at: string): Promise<unknown> {
      const entry = entryOf(repo);
      if (!entry.source) return viaCli(repo, ["engine", "line", "--at", at]);
      return run(() => lineAt(entry.source!, at));
    },
    lineEvents(repo: string, f: LineFilter): Promise<unknown> {
      const entry = entryOf(repo);
      if (!entry.source) {
        return viaCli(repo, [
          "engine", "line", "--events",
          ...(f.since ? ["--since", f.since] : []), ...(f.issue ? ["--issue", String(f.issue)] : []), ...(f.sinceMerge ? ["--since-merge", String(f.sinceMerge)] : []),
        ]);
      }
      return run(() => lineEvents(entry.source!, { since: f.since ?? null, issue: f.issue ?? null, sinceMerge: f.sinceMerge ?? null }));
    },
    lineBrief(repo: string, issue: number): Promise<unknown> {
      const entry = entryOf(repo);
      if (!entry.source) return viaCli(repo, ["engine", "line", "--brief", "--issue", String(issue)]);
      return run(() => lineBrief(entry.source!, { issue }));
    },
  };
}

const run = async (fn: () => unknown) => fn();

// The reader over the real state directory on this host. `cli` runs `apm-flow` for the repository (the fallback).
export function fsLineDeps(cli: LineDeps["cli"], log: LineDeps["log"], base = stateBase()): LineDeps {
  const text = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };
  return {
    stateDir: (repo) => stateDirOf(repo, base),
    read: text,
    identity: (file) => {
      try {
        const s = fs.statSync(file, { bigint: true });
        return `${s.ino}:${s.size}:${s.mtimeNs}`;
      } catch {
        return null;
      }
    },
    cli,
    snapshot: (repo) => {
      const dir = stateDirOf(repo, base);
      const raw = dir ? text(`${dir}/snapshot.json`) : null;
      try {
        return raw === null ? null : JSON.parse(raw);
      } catch {
        return null;
      }
    },
    log,
  };
}
