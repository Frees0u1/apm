// Loaded before every test file (package.json "test": node --import ./test/setup.mjs). Points the personal config
// home and the state home at a fresh temporary directory, so no test reads or writes the real ~/.config/apm
// (active profile, runtime.json) or ~/.local/state/apm. A test that sets either variable itself still wins.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-test-home-"));
process.env.APM_CONFIG_HOME ??= path.join(base, "config");
process.env.XDG_STATE_HOME ??= path.join(base, "state");
