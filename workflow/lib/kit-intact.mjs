// Kit integrity guard. `npm install -g` retires the old package folder with one rename (`<root>/.<name>-<hash>`),
// extracts the new one in place, and deletes the retired folder last. While that runs, a CLI started from the
// package can load old and new files together. This module records the identity of the package folder at start
// (import it first in bin/apm-flow.mjs) and refuses to act when the folder was replaced or a retired sibling exists.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER } from "../../shared/install-marker.mjs";
import { firstLine } from "../../shared/helpers.mjs";

export { INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER };

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The names of npm's retired siblings of `root`: `.<basename>-<hash>`, the hash being 8 letters or digits (npm's
// retire-path.js). A longer or odd suffix (`.apm-backup-2`) is somebody's own folder and must not stop the CLI.
export function retiredSiblings(root, readdir = fs.readdirSync) {
  const prefix = `.${path.basename(root)}-`;
  try {
    return readdir(path.dirname(root)).filter((n) => n.startsWith(prefix) && /^[A-Za-z0-9]{8}$/.test(n.slice(prefix.length)));
  } catch {
    return []; // an unreadable parent says nothing: the other checks still run
  }
}

function inodeOf(root, stat) {
  try {
    return stat(root).ino;
  } catch {
    return null;
  }
}

export function recordKitIdentity({ root = defaultRoot, stat = fs.statSync, readdir = fs.readdirSync } = {}) {
  return { root, ino: inodeOf(root, stat), retired: retiredSiblings(root, readdir) };
}

// Returns null when the kit is intact, else the reason.
export function kitProblem(start, { stat = fs.statSync, readdir = fs.readdirSync } = {}) {
  if (start.retired.length) return `retired package folder present at start (${start.retired[0]})`;
  const now = retiredSiblings(start.root, readdir);
  if (now.length) return `retired package folder present (${now[0]})`;
  const ino = inodeOf(start.root, stat);
  if (ino !== start.ino) return "package folder was replaced";
  return null;
}

let recorded = null;
export function assertKitIntact({ start = recorded ??= recordKitIdentity(), stat, readdir, exit = process.exit, err = console.error } = {}) {
  const why = kitProblem(start, { stat, readdir });
  if (!why) return true;
  err(`${INSTALL_IN_PROGRESS_MARKER} (${why})`);
  exit(INSTALL_IN_PROGRESS_EXIT);
  return false;
}

// The CLI's main module failed to load: no command ran yet, so the host can retry with another copy.
export function exitOnLoadFailure(e, { exit = process.exit, err = console.error } = {}) {
  err(`${INSTALL_IN_PROGRESS_MARKER} (the CLI failed to load: ${firstLine(e)})`);
  return exit(INSTALL_IN_PROGRESS_EXIT);
}

// A lazy load of one CLI module: a failed load exits 75 with the marker before the command acts, and the kit is
// checked after every load, so a package replaced while the command runs never mixes old and new files.
export async function loadChecked(load, { exit = process.exit, err = console.error, ...guard } = {}) {
  let mod;
  try {
    mod = await load();
  } catch (e) {
    return exitOnLoadFailure(e, { exit, err });
  }
  assertKitIntact({ exit, err, ...guard });
  return mod;
}

recorded = recordKitIdentity();
