// The text of a file, or null when it cannot be read (missing, a directory, no access). Callers treat "no file" and
// "unreadable file" the same way: there is nothing to show.
import fs from "node:fs";
import { ignore } from "../shared/ignore.mjs";

export function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    ignore("an unreadable file counts as no file", e);
    return null;
  }
}
