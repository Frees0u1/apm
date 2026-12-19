import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The state folder a test got from `apm-flow state`. An empty or failed answer would make path.join(dir, "engine.json")
// a relative path and write engine state into the repository root, so refuse anything that is not an absolute
// path under the test's temporary folder.
export function stateDirFrom(result) {
  const dir = String(result.stdout ?? "").trim();
  const fail = (why) => {
    throw new Error(`apm-flow state ${why} (exit ${result.status}): ${String(result.stderr ?? "").trim() || "no stderr"}`);
  };
  if (result.status !== 0) fail("failed");
  if (!path.isAbsolute(dir)) fail(`printed "${dir}", not an absolute path`);
  const real = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
  const tmp = real(os.tmpdir());
  const rel = path.relative(tmp, real(dir));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) fail(`printed "${dir}", outside the temporary folder ${tmp}`);
  return dir;
}
