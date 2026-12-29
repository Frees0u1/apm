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
import { readSupervisorSummary } from "../stats.mjs";
import { LIVE_PARTS, livePanelState } from "./panel.mjs";
import { readQueueView, readRunRows } from "./reads.mjs";

export const PROTOCOL = 5;

// The keys `runs` accepts, and the `engine runs --rows` flag or option each one stands for.
const RUN_FLAGS = { all: "--all", attention: "--attention", recentDays: "--recent-days" };
const RUN_OPTIONS = { since: "--since", before: "--before", limit: "--limit" };
const OPS_WITH_ARGS = new Set(["runs", "supervisor-summary"]);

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
  readRunRows,
  readSupervisorSummary,
  configView,
  permissionPanel,
  assertKitIntact,
  version: "",
});

// Validates and normalizes `args` for one `readRunRows` call.
function runsArgs(args) {
  const unknown = Object.keys(args).filter((k) => !Object.hasOwn(RUN_FLAGS, k) && !Object.hasOwn(RUN_OPTIONS, k));
  if (unknown.length) throw bad(`runs: unknown arg ${unknown.join(", ")}`);
  const opt = (k) => (args[k] !== undefined && args[k] !== null ? String(args[k]) : null);
  return { attention: args.attention === true, recentDays: args.recentDays === true, since: opt("since"), before: opt("before"), limit: opt("limit") };
}

const panelInput = (d, root) => ({ config: d.loadConfig(root), dir: d.stateDir(d.primaryRoot(root)), store: d.configStore(root) });

const OPS = {
  hello: (_args, { d }) => ({ protocol: PROTOCOL, version: d.version }),
  "panel-live": (_args, { d, root }) => d.livePanelState(panelInput(d, root)),
  // One part of the live panel (panel.mjs `LIVE_PARTS`): the same JSON as `engine panel --live --part <name>`.
  ...Object.fromEntries(Object.keys(LIVE_PARTS).map((part) => [`panel-${part}`, (_args, { d, root }) => d.liveParts[part](panelInput(d, root))])),
  "merge-queue": (_args, { d, root }) => d.readQueueView(d.statePath(d.primaryRoot(root))),
  runs: (args, { d, root }) => {
    const opts = runsArgs(args);
    return d.readRunRows(d.stateDir(d.primaryRoot(root)), opts);
  },
  "supervisor-summary": (args, { d, root }) => {
    const unknown = Object.keys(args).filter((k) => k !== "since");
    if (unknown.length) throw bad(`supervisor-summary: unknown arg ${unknown.join(", ")}`);
    const since = args.since !== undefined && args.since !== null ? String(args.since) : "1d";
    return d.readSupervisorSummary(d.stateDir(d.primaryRoot(root)), since);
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
    if (!OPS_WITH_ARGS.has(req.op) && Object.keys(args).length) throw bad(`${req.op}: unknown arg ${Object.keys(args).join(", ")}`);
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
