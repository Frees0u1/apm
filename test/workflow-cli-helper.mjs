// Shared fixtures of the command-line tests (workflow-cli*.test.mjs): a stub gh on PATH that records every call, so a
// test can prove nothing was sent to GitHub, and a runner for bin/apm-flow.mjs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

export { PACKAGE_ROOT };
export const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-"));
const log = path.join(bin, "calls.txt");
// `gh api user` answers STUB_GH_LOGIN (fails when unset); anything else answers `[]`.
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nif [ "$1 $2" = "api user" ]; then\n  [ -n "$STUB_GH_LOGIN" ] && echo "$STUB_GH_LOGIN" && exit 0\n  exit 1\nfi\necho '[]'\n`, { mode: 0o755 });
// A last argument that is an object adds environment variables (XDG_STATE_HOME, say) to the run.
export const cliIn = (cwd, ...rest) => {
  fs.rmSync(log, { force: true });
  const extra = typeof rest.at(-1) === "object" ? rest.pop() : {};
  const args = rest;
  const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...extra } });
  return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
};
export const cli = (...args) => cliIn(PACKAGE_ROOT, ...args);
