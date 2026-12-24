#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI. `apm-flow help` lists the commands.
import { assertKitIntact, loadChecked } from "../workflow/lib/kit-intact.mjs";
import fs from "node:fs";
import { COMMANDS } from "../workflow/lib/manifest.mjs";

// Every other module loads on demand, so a command pays only for what it runs. `need` is the one door: a failed load
// exits 75 with the install marker, and the kit is checked after each load, before the command acts. The handler
// modules under workflow/lib/cli/ load through here too, and each has its own `need` for what it loads.
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../workflow/lib/${name}.mjs`);
const { firstLine } = await need("../shared/helpers.mjs");
const usage = async (cmd) => (await lib("help")).usage(cmd);
// The config, repository, GitHub and state helpers most commands share, loaded once. ctx, v2ctx and byLogin stay
// synchronous: the callbacks other modules call take them.
let kitLoad;
const kit = () => (kitLoad ??= lib("cli-kit").then((m) => m.loadKit({ option, fail })));
const argv = process.argv.slice(2);
// argv is parsed once, at the start of main; these are read-only views over that result and never change argv.
// Flags and options count only before `--`; everything after it is positional.
let parsed;
// Positional arguments from index `from` (0 is the command, 1 the sub-command), without the `--` separator.
const positional = (from) => parsed.positional.slice(from);
const arg = (n) => parsed.positional[n];
const flag = (name) => parsed.flags.has(name);
// The first value of an option; a repeated option keeps its first value.
const option = (name, fallback) => parsed.values.get(name)?.[0] ?? fallback;
// Every value of a repeatable option (`--scan a --scan b`).
const options = (name) => parsed.values.get(name) ?? [];
// A usage error: thrown, so every `finally` (a Paseo connection's close) runs; bin/apm-flow.mjs prints it and exits 2.
const fail = (msg) => {
  throw Object.assign(new Error(msg), { exitCode: 2 });
};

// --help/-h prints the command's usage and exits 0; an unknown flag exits 2. Both before anything runs.
async function checkArgs(cmd, args) {
  const { FLAGS } = await lib("cli-flags");
  const allowed = FLAGS[`${cmd} ${args[0]}`] || FLAGS[cmd] || {};
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--help" || a === "-h") {
      console.log(await usage(cmd));
      process.exit(0);
    }
    if (!/^--[a-z]|^-[a-zA-Z]$/.test(a)) continue; // "- rule" or "-5" is a value, not a flag
    if (!(a in allowed)) bad.push(a);
    else if (allowed[a]) {
      // An option's value never looks like a flag: `--title --dry-run` must not eat --dry-run (it once filed for real).
      const v = args[i + 1];
      if (v === undefined || v === "--" || /^--[a-z]|^-[a-zA-Z]$/.test(v)) fail(`apm-flow ${cmd}: ${a} needs a value${v === undefined || v === "--" ? "" : `, not the flag ${v}`}\n${await usage(cmd)}`);
      i++;
    }
  }
  if (bad.length) fail(`apm-flow ${cmd}: unknown flag ${bad.join(", ")} (put \`--\` before a value that starts with -)\n${await usage(cmd)}`);
}

// The engine's own Paseo connection, or the command ends with why there is none.
const paseoOrFail = async () => (await lib("engine/backends/paseo")).connectEngine().then((p) => (assertKitIntact(), p), (e) => fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${firstLine(e?.message || e)}`));
async function emit(cmd, run) {
  let r;
  try {
    r = run();
  } catch (e) {
    if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
    console.error(e.message);
    process.exit(1);
  }
  if (r.json !== undefined) console.log(JSON.stringify(r.json, null, 2));
  else if (r.out) console.log(r.out);
  if (r.exit) process.exit(r.exit);
}
const timing = () => ({ for: option("--for"), until: option("--until"), untilLabel: option("--until-label") });
const readStdin = () => fs.readFileSync(0, "utf8");

// What every handler gets: the parsed command line with its read views, and the shared helpers. One instance of each:
// a handler module never builds its own kit or parse. Handler modules print through print and errPrint, because
// library code does not call console.log.
const handlerContext = () => ({ cmd: parsed.cmd, sub: parsed.sub, rest: parsed.rest, parsed, flag, option, options, positional, arg, fail, usage, emit, kit, timing, readStdin, paseoOrFail, print: console.log, errPrint: console.error });

async function helpCommand() {
  return console.log((await lib("help")).HELP);
}

async function versionCommand() {
  return console.log((await lib("skills")).VERSION);
}

// Every command, alias included, and its handler. Only help and version are inline; every other handler is in a
// module under workflow/lib/cli/ and loads through lib(), so the kit is checked after the load.
// test/workflow-manifest.test.mjs reads these keys: one entry per line.
const COMMAND_TABLE = {
  help: helpCommand,
  "--help": helpCommand,
  "-h": helpCommand,
  version: versionCommand,
  "--version": versionCommand,
  setup: async (cli) => (await lib("cli/setup")).setup(cli),
  init: async (cli) => (await lib("cli/setup")).init(cli),
  config: async (cli) => (await lib("cli/config")).config(cli),
  repos: async (cli) => (await lib("cli/local")).repos(cli),
  mcp: async (cli) => (await lib("cli/local")).mcp(cli),
  permissions: async (cli) => (await lib("cli/config")).permissions(cli),
  profile: async (cli) => (await lib("cli/config")).profile(cli),
  override: async (cli) => (await lib("cli/config")).override(cli),
  pause: async (cli) => (await lib("cli/config")).pauseResume(cli),
  resume: async (cli) => (await lib("cli/config")).pauseResume(cli),
  defer: async (cli) => (await lib("cli/config")).defer(cli),
  undefer: async (cli) => (await lib("cli/config")).defer(cli),
  rules: async (cli) => (await lib("cli/config")).rules(cli),
  runtime: async (cli) => (await lib("cli/config")).runtime(cli),
  migrate: async (cli) => (await lib("cli/local")).migrate(cli),
  model: async (cli) => (await lib("cli/config")).model(cli),
  doctor: async (cli) => (await lib("cli/local")).doctor(cli),
  test: async (cli) => (await lib("cli/local")).test(cli),
  cleanup: async (cli) => (await lib("cli/local")).cleanup(cli),
  skills: async (cli) => (await lib("cli/local")).skills(cli),
  labels: async (cli) => (await lib("cli/local")).labels(cli),
  supervisor: async (cli) => (await lib("cli/work")).supervisor(cli),
  merge: async (cli) => (await lib("cli/work")).merge(cli),
  start: async (cli) => (await lib("cli/work")).start(cli),
  say: async (cli) => (await lib("cli/work")).say(cli),
  status: async (cli) => (await lib("cli/work")).status(cli),
  pool: async (cli) => (await lib("cli/work")).pool(cli),
  promote: async (cli) => (await lib("cli/work")).promote(cli),
  hold: async (cli) => (await lib("cli/work")).hold(cli),
  work: async (cli) => (await lib("cli/work")).work(cli),
  verdict: async (cli) => (await lib("cli/work")).verdict(cli),
  admit: async (cli) => (await lib("cli/work")).admit(cli),
  decide: async (cli) => (await lib("cli/work")).decide(cli),
  engine: async (cli) => (await lib("cli/engine")).engine(cli),
  "pr-assets": async (cli) => (await lib("cli/github")).prAssets(cli),
  webhook: async (cli) => (await lib("cli/github")).webhook(cli),
  "pr-label": async (cli) => (await lib("cli/github")).prLabel(cli),
  "issue-state": async (cli) => (await lib("cli/github")).issueState(cli),
  ci: async (cli) => (await lib("cli/github")).ci(cli),
  audit: async (cli) => (await lib("cli/github")).audit(cli),
  report: async (cli) => (await lib("cli/github")).report(cli),
  notify: async (cli) => (await lib("cli/github")).notify(cli),
  quota: async (cli) => (await lib("cli/config")).quota(cli),
  corrections: async (cli) => (await lib("cli/github")).prCheck(cli),
  artifacts: async (cli) => (await lib("cli/github")).prCheck(cli),
  request: async (cli) => (await lib("cli/github")).request(cli),
  review: async (cli) => (await lib("cli/github")).review(cli),
  "agy-settings": async (cli) => (await lib("cli/local")).agySettings(cli),
  state: async (cli) => (await lib("cli/local")).state(cli),
  stats: async (cli) => (await lib("cli/local")).stats(cli),
  schedule: async (cli) => (await lib("cli/local")).schedule(cli),
  identity: async (cli) => (await lib("cli/identity")).identity(cli),
  hooks: async (cli) => (await lib("cli/local")).hooks(cli),
  memory: async (cli) => (await lib("cli/local")).memory(cli),
  lint: async (cli) => (await lib("cli/local")).lint(cli),
};

async function main() {
  if (COMMANDS.includes(argv[0]) && !["help", "version"].includes(argv[0])) await checkArgs(argv[0], argv.slice(1));
  parsed = (await lib("cli-args")).parseArgs(argv, (await lib("cli-flags")).FLAGS);
  const name = parsed.cmd ?? "help";
  if (!Object.hasOwn(COMMAND_TABLE, name)) fail(`Unknown command "${parsed.cmd}". Run apm-flow help.`);
  return COMMAND_TABLE[name](handlerContext());
}

export { main };
