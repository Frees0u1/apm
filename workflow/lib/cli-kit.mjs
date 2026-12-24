// The config, repository, GitHub and state helpers most `apm-flow` commands share. bin/cli.mjs loads this module on
// demand (a command that needs none of it never pays for it) and passes its own `option` and `fail`. The handler
// modules in workflow/lib/cli/ get the same loaded instance through the `kit` of their handler context.
import { ignore } from "../../shared/ignore.mjs";
import * as cfg from "./config.mjs";
import { actor } from "./config/store.mjs";
import { makeGh } from "./github.mjs";
import * as repos from "./repos.mjs";
import * as state from "./state.mjs";

// ctx, v2ctx and byLogin are synchronous on purpose: the callbacks other modules call take them.
// One kit is built for each CLI call, with that call's env and cwd: every helper below reads them from here and never
// from `process`, so two calls in one process do not see each other's folders.
export function loadKit({ option, fail, env, cwd }) {
  const { NO_PROFILE } = cfg;
  const repoRoot = (at = cwd) => cfg.repoRoot(at);
  const primaryRoot = (at = cwd) => cfg.primaryRoot(at);
  const configStore = (root) => cfg.configStore(root, env);
  const activeProfile = (root) => cfg.activeProfile(root, env);
  const identitySettings = (root = repoRoot()) => cfg.identitySettings(root, env);
  const loadConfig = (root = repoRoot(), opts = {}) => cfg.loadConfig(root, { ...opts, env });
  const statePath = (root) => state.statePath(root, env);
  const stateDir = (root) => state.stateDir(root, env);
  const boundGh = (root, opts = {}) => makeGh(root, { env, ...opts });
  const loadRepoConfig = (root = repoRoot()) => {
    const config = loadConfig(root);
    repos.tryRegisterRepo(config.root, { env });
    return config;
  };
  const ctx = () => {
    const config = loadRepoConfig();
    return { config, gh: boundGh(config.root) };
  };
  // Config v2 commands (workflow/lib/config/commands.mjs): the store of this checkout, the login to record, output.
  const v2ctx = () => {
    const root = repoRoot();
    let primary = null;
    try {
      primary = primaryRoot(root);
    } catch (e) {
      ignore("no primary checkout found: primary stays null", e);
    }
    return { root, primary, store: configStore(root) };
  };
  const byLogin = (root) => {
    const given = option("--by");
    let maintainers = [];
    try {
      maintainers = loadConfig(root).maintainers;
    } catch (e) {
      ignore("config cannot be loaded: no maintainers are known for the actor", e);
    }
    return actor({ by: given, maintainers, env });
  };
  // Sets keys ("a.b" for nested ones) in the maintainer's active local profile (shared by every worktree of the
  // repository), keeping comments and the rest.
  const setPersonal = (root, values) => {
    const profile = activeProfile(root);
    if (!profile) fail(NO_PROFILE);
    const store = configStore(root);
    for (const [k, v] of Object.entries(values)) store.editProfile(profile, k, v, { by: actor({ env }) });
  };
  return { ...cfg, ...state, repos, makeGh: boundGh, actor: (opts = {}) => actor({ env, ...opts }), ignore, env, cwd, repoRoot, primaryRoot, configStore, activeProfile, identitySettings, loadConfig, statePath, stateDir, loadRepoConfig, ctx, v2ctx, byLogin, setPersonal };
}
