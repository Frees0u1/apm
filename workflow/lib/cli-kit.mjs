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
export function loadKit({ option, fail }) {
  const { loadConfig, repoRoot, primaryRoot, configStore, activeProfile, NO_PROFILE } = cfg;
  const loadRepoConfig = (root = repoRoot()) => {
    const config = loadConfig(root);
    repos.tryRegisterRepo(config.root);
    return config;
  };
  const ctx = () => {
    const config = loadRepoConfig();
    return { config, gh: makeGh(config.root) };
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
    return actor({ by: given, maintainers });
  };
  // Sets keys ("a.b" for nested ones) in the maintainer's active local profile (shared by every worktree of the
  // repository), keeping comments and the rest.
  const setPersonal = (root, values) => {
    const profile = activeProfile(root);
    if (!profile) fail(NO_PROFILE);
    const store = configStore(root);
    for (const [k, v] of Object.entries(values)) store.editProfile(profile, k, v, { by: actor({ env: process.env }) });
  };
  return { ...cfg, ...state, repos, makeGh, actor, ignore, loadRepoConfig, ctx, v2ctx, byLogin, setPersonal };
}
