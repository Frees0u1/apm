// Gives a scratch repository an active local profile (config v2 has no fallback to .github/apm.yml), in the config
// home the test's environment names (test/setup.mjs points APM_CONFIG_HOME at a temporary directory).
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";

export function useLocalProfile(root, { text = "# test profile\n{}\n", name = "default", env = process.env } = {}) {
  const store = new ConfigStore({ root, slug: repoSlug(root), env });
  store.writeProfileText(name, text, { by: "test", replace: true });
  store.use(name, "test");
  return store;
}
