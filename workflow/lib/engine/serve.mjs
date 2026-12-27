// `apm-flow engine serve --stdio`: one long-lived, read-only NDJSON worker for the board's poll reads
// (workflow/spec/engine.md, "engine serve"). Each stdin line is `{id, op, args}`; each stdout line is
// `{id, ok:true, json}` or `{id, ok:false, error}`. Requests run one at a time, in order. State is read again for every
// request. The git answers (workflow/lib/git-facts.mjs) and the resolved config are reused while their sources are
// unchanged (config files, runtime.json, the recorded base commit, override end times, the git config file), so a warm
// read starts no git process and never answers from a stale copy. Nothing here exits the process except
// the kit check, which runs before each request.
import readline from "node:readline";
import { firstLine } from "../../../shared/helpers.mjs";
import { configStore, loadConfig, primaryRoot } from "../config.mjs";
import { configView, permissionPanel } from "../config/commands.mjs";
import { assertKitIntact } from "../kit-intact.mjs";
import { stateDir, statePath } from "../state.mjs";
import { LIVE_PARTS, livePanelState } from "./panel.mjs";
import { engineRead, readQueueView } from "./reads.mjs";

export const PROTOCOL = 5;

// The keys `runs` accepts, and the `engine runs --rows` flag or option each one stands for.
const RUN_FLAGS = { all: "--all", attention: "--attention" };
const RUN_OPTIONS = { since: "--since", before: "--before", limit: "--limit" };

const bad = (message) => Object.assign(new Error(message), { reply: true });

const defaults = () => ({
  loadConfig,
  configStore,
  primaryRoot,
  stateDir,
  statePath,
  livePanelState,
  liveParts: LIVE_PARTS,
  readQueueView,
  engineRead,
  configView,
  permissionPanel,
  assertKitIntact,
  version: "",
});

// A fresh flag/option/positional view of `args` for one `engineRead` call; `--rows` is always on.
function runsShim(args) {
  const unknown = Object.keys(args).filter((k) => !Object.hasOwn(RUN_FLAGS, k) && !Object.hasOwn(RUN_OPTIONS, k));
  if (unknown.length) throw bad(`runs: unknown arg ${unknown.join(", ")}`);
  const flags = new Set(["--rows", "--json"]);
  for (const [k, f] of Object.entries(RUN_FLAGS)) if (args[k] === true) flags.add(f);
  const options = new Map();
  for (const [k, f] of Object.entries(RUN_OPTIONS)) if (args[k] !== undefined && args[k] !== null) options.set(f, String(args[k]));
  return { flag: (f) => flags.has(f), option: (f, fallback = null) => options.get(f) ?? fallback, positional: () => [] };
}

const panelInput = (d, root) => ({ config: d.loadConfig(root), dir: d.stateDir(d.primaryRoot(root)), store: d.configStore(root) });

const OPS = {
  hello: (_args, { d }) => ({ protocol: PROTOCOL, version: d.version }),
  "panel-live": (_args, { d, root }) => d.livePanelState(panelInput(d, root)),
  // One part of the live panel (panel.mjs `LIVE_PARTS`): the same JSON as `engine panel --live --part <name>`.
  ...Object.fromEntries(Object.keys(LIVE_PARTS).map((part) => [`panel-${part}`, (_args, { d, root }) => d.liveParts[part](panelInput(d, root))])),
  "merge-queue": (_args, { d, root }) => d.readQueueView(d.statePath(d.primaryRoot(root))),
  runs: (args, { d, root }) => {
    const shim = runsShim(args);
    return JSON.parse(d.engineRead("runs", d.stateDir(d.primaryRoot(root)), shim, "engine runs").out);
  },
  // The config page's read: no resolved config, so no permission lists (`permission-view` gives those).
  "config-page": (_args, { d, root }) => d.configView(d.configStore(root), { primary: d.primaryRoot(root) }).json,
  // `config --view --json` as before, with both permission lists: an older board reads this op and still shows its panel.
  "config-view": (_args, { d, root }) => {
    // A config that does not load is what this page reports (`sources` carries the errors): it only loses the permission lists.
    let config;
    try {
      config = d.loadConfig(root);
    } catch {
      config = undefined;
    }
    return d.configView(d.configStore(root), { primary: d.primaryRoot(root), config }).json;
  },
  // The permission panel's lists, read when the panel opens. A config that does not load gives `{}`, as `config-view` carries none then.
  "permission-view": (_args, { d, root }) => {
    let config;
    try {
      config = d.loadConfig(root);
    } catch {
      return {};
    }
    return d.permissionPanel(d.configStore(root), config);
  },
};

// One request line to one reply object. Never throws.
export function handleRequest(line, { root, deps = {} }) {
  const d = { ...defaults(), ...deps };
  let id = null;
  try {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      throw bad("not JSON");
    }
    if (!req || typeof req !== "object" || Array.isArray(req)) throw bad("a request is a JSON object");
    id = req.id ?? null;
    if (typeof req.op !== "string" || !req.op) throw bad("op is required");
    const args = req.args ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) throw bad("args must be an object");
    if (!Object.hasOwn(OPS, req.op)) throw bad(`unknown op ${req.op}`);
    // Only `runs` takes args; any key on another op is an unknown key.
    if (req.op !== "runs" && Object.keys(args).length) throw bad(`${req.op}: unknown arg ${Object.keys(args).join(", ")}`);
    return { id, ok: true, json: OPS[req.op](args, { d, root }) };
  } catch (e) {
    return { id, ok: false, error: firstLine(e) };
  }
}

// Reads requests from `input` until it ends; writes one reply line each to `output`. Resolves at end of input.
export async function serve({ input, output, root, deps = {} }) {
  const d = { ...defaults(), ...deps };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    // The package may have been replaced since the last request: stop before any reply, so the host retries.
    if (!d.assertKitIntact(deps.kit)) return;
    output.write(`${JSON.stringify(handleRequest(line, { root, deps }))}\n`);
  }
}
