// Flushes a directory's entries to disk. Strict: an open or sync error propagates. Otherwise it is ignored, because some
// platforms cannot sync a directory and that only weakens the guarantee.
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";

export function syncDir(dir, { strict = false } = {}) {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if (strict) throw e;
    ignore("a directory that cannot be synced (some platforms) is only a weaker guarantee", e);
  }
}
