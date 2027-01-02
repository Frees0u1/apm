import path from "node:path";
import { checkEntries } from "../../shared/config-schema.mjs";

// The dependency install of an npm repository, judged without running anything: stale when `node_modules` is
// missing, was not installed from the lockfile (no `node_modules/.package-lock.json`), or the lockfile changed
// after the last install. Only a repository whose test, setup or check commands actually run npm is judged; any
// other stack's install is the repository's own `commands.setup`, which doctor cannot date. Returns null when
// not applicable, else { stale, reason }.
export function depsState(config, { root, exists, mtime }) {
  if (!exists(path.join(root, "package.json"))) return null;
  const commands = [config?.commands?.test, config?.commands?.setup, ...checkEntries(config?.checks).map((c) => c.command)];
  if (!commands.some((c) => typeof c === "string" && /\bnpm\b/.test(c))) return null;
  const nm = path.join(root, "node_modules");
  if (!exists(nm)) return { stale: true, reason: "node_modules is missing" };
  const lock = path.join(root, "package-lock.json");
  if (exists(lock)) {
    const marker = path.join(nm, ".package-lock.json");
    if (!exists(marker)) return { stale: true, reason: "node_modules was not installed from package-lock.json (no .package-lock.json inside it)" };
    if ((mtime(marker) ?? 0) < (mtime(lock) ?? 0)) return { stale: true, reason: "package-lock.json changed after the last install" };
  }
  return { stale: false, reason: "node_modules matches package-lock.json" };
}
