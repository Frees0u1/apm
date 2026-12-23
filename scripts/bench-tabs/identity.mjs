// Which GitHub identity runs the benchmark's reads. In an agent session the `gh` wrapper signs in as the GitHub App,
// and `whoami` and `boardPrs` get HTTP 403 with that token. The person's own login can read them.
// Pure: the caller passes the env and the probes, so the unit tests need no network and no subprocess.
import path from "node:path";
import { humanGhEnv, isAgentSession, isWrapperDir } from "../../workflow/lib/identity.mjs";

export const IDENTITY_MODES = ["auto", "person", "app"];

// mode: "auto" | "person" | "app".
// probeLogin(): the login of the person `gh` is signed in as, or null. repoUsesApp(): whether the repository config has
// `identity: app`. wrapperDir: the directory of the identity wrapper for `gh`.
// Returns { identity: "person" | "app", env }.
export function resolveBenchIdentity({ mode = "auto", env = process.env, probeLogin, repoUsesApp, wrapperDir }) {
  if (mode === "person") return { identity: "person", env: humanGhEnv(env) };
  if (mode === "app") return { identity: "app", env: appEnv(env, wrapperDir) };
  const wrapped = isAgentSession(env) && (env.APM_IDENTITY === "app" || (env.PATH ?? "").split(path.delimiter).some(isWrapperDir) && repoUsesApp());
  if (!wrapped) return { identity: "person", env: humanGhEnv(env) };
  return probeLogin() ? { identity: "person", env: humanGhEnv(env) } : { identity: "app", env: { ...env } };
}

// The App wrapper first on PATH, so `gh` signs in as the App even from a human shell.
function appEnv(env, wrapperDir) {
  const rest = (env.PATH ?? "").split(path.delimiter).filter((d) => d && !isWrapperDir(d));
  return { ...env, APM_IDENTITY: "app", PATH: [wrapperDir, ...rest].join(path.delimiter) };
}
