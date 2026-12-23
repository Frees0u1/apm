// Atomic file writer: writes to a sibling temp file with `flag: "wx"`, renames it onto the target,
// and unlinks the temp file on any write or rename error before rethrowing the original error.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

export function atomicWrite(file, text, { mode, dirMode } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let created = false;
  try {
    fs.writeFileSync(tmp, text, mode !== undefined ? { flag: "wx", mode } : { flag: "wx" });
    created = true;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (created || err?.code !== "EEXIST") {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (cleanErr) {
        ignore("failed to remove temporary file after atomic write error", cleanErr);
      }
    }
    throw err;
  }
}
