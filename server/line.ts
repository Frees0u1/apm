// The Agents line's reads in the board server's own process (docs/design.md section 10.12.2). The engine writes two activity
// projections at the end of each tick (workflow/lib/engine/state/activity.mjs): the full one (`line/activity.json`) and
// the hot one (`line/hot.json`, the rows of the last day and of the open issues). The live line (`lineAt`, always now) and
// the push identity come from the hot file. The brief of one issue comes from the full file, which is parsed only when a
// brief is read. The board has no replay, so no read asks for another time. This reader parses each file once per file
// identity and folds it with the same pure fold the CLI uses (shared/line-history.mjs), so a refresh starts no CLI process.
// It falls back to one `apm-flow engine line` call per read when the file is missing, invalid or newer, when the state
// directory is of a newer layout than this build reads, or when the fold throws on the file.
// It serves the projection as of the last tick: it does not check the source files, because that check would fold the whole
// source on the plugin's event loop after each write. Dependencies are injected so test/board-line-reader.test.ts uses fakes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { stateBase, stateDirOf } from "./agents.ts";
import { checkProjection, lineAt, lineBrief, loadProjection, projectionSource, type LineProjection, type LineSource } from "../shared/line-history.mjs";
import { ignore } from "../shared/ignore.mjs";
import { STATE_VERSION } from "../shared/state-version.mjs";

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
  // The time now (ms): the time the live line is folded at.
  now(): number;
};

const FULL = "line/activity.json";
const HOT = "line/hot.json";
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

// The parsed projection, or why it is not usable: the check the CLI applies (shared/line-history.mjs `checkProjection`).
export function parseProjection(text: string): { cache: LineProjection } | { why: string } {
  let cache: unknown;
  try {
    cache = JSON.parse(text);
  } catch (e) {
    ignore("the reason is returned as data: not JSON", e);
    return { why: "not JSON" };
  }
  const status = checkProjection(cache, digest);
  return status === "valid" ? { cache: cache as LineProjection } : { why: status === "newer" ? "newer format" : "invalid" };
}

// `source` is null when the reads go through the CLI. `projection` is the identity of the projection file it was built from.
type Entry = { id: string; projection: string | null; source: LineSource | null };

export function createLineReader(deps: LineDeps) {
  // One entry for each repository and projection file (HOT or FULL), keyed `<repo>\0<file>`.
  const entries = new Map<string, Entry>();
  const keyOf = (repo: string, name: string) => `${repo}\0${name}`;
  const fileOf = (repo: string, name: string) => {
    const dir = deps.stateDir(repo);
    return dir ? `${dir}/${name}` : null;
  };
  // The identity of a projection file of the repository now, or null (no state directory or no file).
  const fileIdentity = (repo: string, name: string) => {
    const file = fileOf(repo, name);
    return file ? deps.identity(file) : null;
  };
  // The state directory's version, or null when it is not stamped or not readable.
  const stateVersion = (repo: string) => {
    const file = fileOf(repo, "state.json");
    const text = file ? deps.read(file) : null;
    try {
      const v = text === null ? null : (JSON.parse(text) as { v?: unknown }).v;
      return typeof v === "number" ? v : null;
    } catch (e) {
      ignore("text that is not JSON has no version", e);
      return null;
    }
  };
  const parseFullProjection = (text: string, dir: string): { cache: LineProjection } | { why: string; missingShard?: boolean } => {
    try {
      JSON.parse(text);
    } catch (e) {
      ignore("the reason is returned as data: not JSON", e);
      return { why: "not JSON" };
    }
    const loaded = loadProjection(text, (shardName) => deps.read(`${dir}/line/shards/${shardName}`), digest);
    if (loaded.status === "valid") return { cache: loaded.cache };
    if (loaded.status === "newer") return { why: "newer format" };
    if (loaded.status === "old") return { why: "older format" };
    if (loaded.status === "missing-shard") return { why: "missing a shard", missingShard: true };
    return { why: "invalid" };
  };
  // The entry for the files' current identity (the projection file `name` and state.json): built once, then reused until
  // one changes. A file is read and parsed only here, so the full file is parsed only when a read needs it.
  function entryOf(repo: string, name: string): Entry {
    const projection = fileIdentity(repo, name);
    const state = fileOf(repo, "state.json");
    const id = `${projection ?? "none"}|${(state && deps.identity(state)) ?? "none"}`;
    const hit = entries.get(keyOf(repo, name));
    if (hit && hit.id === id) return hit;
    let source: LineSource | null = null;
    let cacheEntry = true;
    const dir = deps.stateDir(repo);
    const file = fileOf(repo, name);
    const text = projection === null || !file ? null : deps.read(file);
    const version = stateVersion(repo);
    if (version !== null && version > STATE_VERSION) {
      deps.log(`line ${repo}: the state directory is at version ${version}, this build reads up to ${STATE_VERSION}; reading through the CLI`);
    } else if (text === null) {
      if (projection !== null) deps.log(`line ${repo}: ${name} is unreadable; reading through the CLI`);
    } else {
      const parsed = name === FULL && dir ? parseFullProjection(text, dir) : parseProjection(text);
      if ("cache" in parsed) {
        // The retained review record of one PR for a `review.planned` event without its own reason, cached for the life
        // of this entry (a legacy zero-reviewer plan versus an unknown one). A missing or unreadable record is unknown.
        const reviews = new Map<number, { planned: number; why: string } | null>();
        const reviewOf = (pr: number) => {
          if (!reviews.has(pr)) {
            let rec: { planned: number; why: string } | null = null;
            if (dir) {
              try {
                const raw = deps.read(`${dir}/reviews/pr-${pr}.json`);
                const doc = raw ? JSON.parse(raw) as { v?: unknown; planned?: unknown; why?: unknown } : null;
                rec = doc?.v === 1 && Number.isSafeInteger(doc.planned) && typeof doc.why === "string"
                  ? { planned: doc.planned as number, why: doc.why as string } : null;
              } catch (e) {
                ignore("a plan record that is not JSON counts as no record", e);
                rec = null;
              }
            }
            reviews.set(pr, rec);
          }
          return reviews.get(pr) ?? null;
        };
        source = { ...projectionSource(parsed.cache), snapshot: () => deps.snapshot(repo), reviewOf };
      } else {
        deps.log(`line ${repo}: ${name} is ${parsed.why}; reading through the CLI`);
        if ("missingShard" in parsed && parsed.missingShard) cacheEntry = false;
      }
    }
    const entry: Entry = { id, projection, source };
    if (cacheEntry) entries.set(keyOf(repo, name), entry);
    else entries.delete(keyOf(repo, name));
    return entry;
  }
  // One read: the fold over the projection, else one CLI call (its answer is not kept: a live read asks for a new time each
  // time). A fold that throws on the file is not the caller's mistake: the entry falls back to the CLI until the file changes.
  // A usage error (a bad filter) is the caller's, so it is thrown.
  async function serve(repo: string, name: string, fold: (source: LineSource) => unknown, args: string[]): Promise<unknown> {
    const entry = entryOf(repo, name);
    if (entry.source) {
      try {
        return fold(entry.source);
      } catch (e) {
        if ((e as { usage?: boolean }).usage) throw e;
        deps.log(`line ${repo}: folding ${name} failed (${(e as Error).message}); reading through the CLI`);
        entry.source = null;
      }
    }
    return deps.cli(repo, args);
  }

  return {
    // The identity of the hot projection file now; the push compares it with the last one it saw.
    identityOf: (repo: string) => fileIdentity(repo, HOT),
    // A repository left the settings: its served projections go.
    forgetRepo: (repo: string) => { entries.delete(keyOf(repo, HOT)); entries.delete(keyOf(repo, FULL)); },
    // The identity of the hot projection file the last live read served (undefined before the first one).
    servedIdentity: (repo: string) => entries.get(keyOf(repo, HOT))?.projection,
    // The live line: the hot file folded at now (the hot file holds every row of the last day and of the open issues).
    // The CLI fallback asks for the same time.
    lineAt: (repo: string) => {
      const at = new Date(deps.now()).toISOString();
      return serve(repo, HOT, (s) => lineAt(s, at), ["engine", "line", "--at", at]);
    },
    lineBrief: (repo: string, issue: number) => serve(repo, FULL, (s) => lineBrief(s, { issue }), ["engine", "line", "--brief", "--issue", String(issue)]),
  };
}

// The reader over the real state directory on this host. `cli` runs `apm-flow` for the repository (the fallback).
export function fsLineDeps(cli: LineDeps["cli"], log: LineDeps["log"], base = stateBase()): LineDeps {
  const text = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch (e) {
      ignore("an unreadable file counts as no file", e);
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
      } catch (e) {
        ignore("a file that cannot be stat'ed has no stamp", e);
        return null;
      }
    },
    cli,
    snapshot: (repo) => {
      const dir = stateDirOf(repo, base);
      const raw = dir ? text(`${dir}/snapshot.json`) : null;
      try {
        return raw === null ? null : JSON.parse(raw);
      } catch (e) {
        ignore("a snapshot that is not JSON counts as no snapshot", e);
        return null;
      }
    },
    log,
    now: () => Date.now(),
  };
}
