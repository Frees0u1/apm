// The files backend: the engine state over today's layout (store.mjs documents it), so an old and a new caller can share
// one directory. This is the only code in state/ that knows a path, a file name or a lock name.
import fs from "node:fs";
import path from "node:path";
import { appendEvent, fileKey, locked, readEvents, readJson, readRecords, writeJson } from "../store.mjs";
import { buildState } from "./common.mjs";

// The file names are literals (the same as store.mjs's constants) so store.mjs can import state/ without an import cycle
// reading a constant before it is defined.
const SINGLE_FILES = {
  stalls: "stalls.json",
  merges: "merges.json",
  queue: "queue.json",
  snapshot: "snapshot.json",
  health: "engine.json",
  "engine.lease": "engine.lease",
  drops: "drops.json",
  works: "works.json",
  watch: "watch.json",
  narrative: "narrative.json",
  usage: "usage.json",
  "quota-rejections": "quota-rejections.json",
  preflight: "preflight.json",
  seen: "blocked-seen.json",
  cleanup: "cleanup.json",
  "merge-lock": "merge-lock.json",
  "merge-queue": "merge-queue.json",
  version: "state.json",
  "repo-base": "repo-base.json",
};
const KEYED_FILES = {
  implementers: { dir: "implementers", file: (key) => `${fileKey(key)}.json` },
  reviews: { dir: "reviews", file: (key) => `pr-${fileKey(key)}.json` },
};
const FILE_KEYED = { runs: true, signals: true, decisions: true };

export function filesState(dir, { store = null, now = () => Date.now(), eventsMaxBytes, lockTries = 40 } = {}) {
  const fileOf = (space, key) => {
    if (SINGLE_FILES[space]) return path.join(dir, SINGLE_FILES[space]);
    if (KEYED_FILES[space]) return path.join(dir, KEYED_FILES[space].dir, KEYED_FILES[space].file(key));
    if (FILE_KEYED[space]) return path.join(dir, space, `${fileKey(key)}.json`);
    throw new Error(`no state space "${space}"`);
  };
  const subdir = (space) => KEYED_FILES[space]?.dir ?? space;

  const prims = {
    get: (space, key) => readJson(fileOf(space, key), null),
    put: (space, key, value) => {
      const file = fileOf(space, key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJson(file, value);
    },
    del: (space, key) => fs.rmSync(fileOf(space, key), { force: true }),
    all: (space) => readRecords(dir, subdir(space)),
    place: (name) => path.join(dir, name),
    named: (name, fn) => locked(dir, `${name}.lock`, fn, { tries: lockTries }),
    append: (e, at) => JSON.parse(appendEvent(dir, e, at, eventsMaxBytes ? { maxBytes: eventsMaxBytes } : undefined)),
    read: (filter) => readEvents(dir, filter),
  };
  return buildState(prims, { store, now });
}
