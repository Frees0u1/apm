#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI. `apm-flow help` lists the commands.
import { assertKitIntact, loadChecked } from "../workflow/lib/kit-intact.mjs";
import fs from "node:fs";
import { format } from "node:util";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../workflow/lib/manifest.mjs";

// Every other module loads on demand, so a command pays only for what it runs. `need` is the one door: a failed load
// exits 75 with the install marker, and the kit is checked after each load, before the command acts. The handler
// modules under workflow/lib/cli/ load through here too, and each has its own `need` for what it loads.
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../workflow/lib/${name}.mjs`);
const { CliExit, isCliExit } = await lib("cli-exit");
const usage = async (cmd) => (await lib("help")).usage(cmd);
// The real path of the entry file, for a command that starts apm-flow again (setup, schedule). It comes from the kit's
// own folder, not from the argv of whoever called `run`.
const BIN = fs.realpathSync(fileURLToPath(new URL("./apm-flow.mjs", import.meta.url)));
// The cli-kit module is the one cache that outlives a call: the module is the same for every call. The kit object is not;
// it is built for each call with that call's env and cwd.
let kitModule;
const loadKitModule = () => (kitModule ??= lib("cli-kit"));

// A usage error: thrown, so every `finally` (a Paseo connection's close) runs; `run` writes it to stderr and gives 2.
const fail = (msg) => {
  throw Object.assign(new Error(msg), { exitCode: 2 });
};
const exit = (code) => {
  throw new CliExit(code);
};

// --help/-h prints the command's usage and exits 0; an unknown flag exits 2. Both before anything runs.
function isLiteralIgnoreKey(cmd, sub, flag, value) {
  return cmd === "follow-up" && sub === "missing" && flag === "--ignore" && value !== undefined;
}

async function checkArgs(cmd, args, print) {
  const { FLAGS } = await lib("cli-flags");
  const allowed = FLAGS[`${cmd} ${args[0]}`] || FLAGS[cmd] || {};
  const invalidValue = cmd === "follow-up" && args[0] === "edit" ? (message) => { throw new Error(message); } : fail;
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--help" || a === "-h") {
      print(await usage(cmd));
      exit(0);
    }
    if (!/^--[a-z]|^-[a-zA-Z]$/.test(a)) continue; // "- rule" or "-5" is a value, not a flag
    if (!(a in allowed)) bad.push(a);
    else if (allowed[a]) {
      // An option's value never looks like a flag: `--title --dry-run` must not eat --dry-run (it once filed for real).
      const v = args[i + 1];
      if (isLiteralIgnoreKey(cmd, args[0], a, v)) {
        i++;
        continue;
      }
      if (v === undefined || v === "--" || /^--[a-z]|^-[a-zA-Z]$/.test(v)) invalidValue(`apm-flow ${cmd}: ${a} needs a value${v === undefined || v === "--" ? "" : `, not the flag ${v}`}\n${await usage(cmd)}`);
      i++;
    }
  }
  if (bad.length) fail(`apm-flow ${cmd}: unknown flag ${bad.join(", ")} (put \`--\` before a value that starts with -)\n${await usage(cmd)}`);
}

// Opens a backend through the factory, checking the kit after connecting and before use.
const openBackend = async (opts, fn) => {
  const { withBackend } = await lib("engine/backends/factory");
  return withBackend({ checkKit: assertKitIntact, fail, ...opts }, fn);
};

// What every handler gets: the parsed command line with its read views, and the shared helpers. Built for each call:
// the views read that call's own parse, and print, errPrint and write go to that call's own streams. A handler module
// never builds its own kit or parse, and never reads `process`: its env, cwd and exit come from here. Handler modules
// print through print and errPrint, because library code does not call console.log.
function handlerContext({ parsed, env, cwd, stdout, stderr }) {
  // argv is parsed once, at the start of `run`; these are read-only views over that result and never change argv.
  // Flags and options count only before `--`; everything after it is positional.
  // Positional arguments from index `from` (0 is the command, 1 the sub-command), without the `--` separator.
  const positional = (from) => parsed.positional.slice(from);
  const arg = (n) => parsed.positional[n];
  const flag = (name) => parsed.flags.has(name);
  // The first value of an option; a repeated option keeps its first value.
  const option = (name, fallback) => parsed.values.get(name)?.[0] ?? fallback;
  // Every value of a repeatable option (`--scan a --scan b`).
  const options = (name) => parsed.values.get(name) ?? [];
  // The config, repository, GitHub and state helpers most commands share, loaded once for this call. ctx, v2ctx and
  // byLogin stay synchronous: the callbacks other modules call take them.
  let kitLoad;
  const kit = () => (kitLoad ??= loadKitModule().then((m) => m.loadKit({ option, fail, env, cwd })));
  const write = (text) => void stdout.write(text);
  const print = (...a) => write(`${format(...a)}\n`);
  const errPrint = (...a) => void stderr.write(`${format(...a)}\n`);
  async function emit(cmd, body) {
    let r;
    try {
      r = body();
    } catch (e) {
      if (isCliExit(e)) throw e;
      if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
      errPrint(e.message);
      exit(1);
    }
    if (r.warn) errPrint(r.warn);
    if (r.json !== undefined) print(JSON.stringify(r.json, null, 2));
    else if (r.out) print(r.out);
    if (r.exit) exit(r.exit);
  }
  const withBackend = (opts, fn) => (typeof opts === "function"
    ? openBackend({ log: (m) => errPrint(m) }, opts)
    : openBackend({ log: (m) => errPrint(m), ...opts }, fn));
  const timing = () => ({ for: option("--for"), until: option("--until"), untilLabel: option("--until-label") });
  const readStdin = () => fs.readFileSync(0, "utf8");
  return { cmd: parsed.cmd, sub: parsed.sub, rest: parsed.rest, parsed, flag, option, options, positional, arg, fail, usage, emit, kit, timing, readStdin, withBackend, print, errPrint, write, stdout, stderr, env, cwd, exit, bin: BIN };
}

async function helpCommand(cli) {
  cli.print((await lib("help")).HELP);
}

async function versionCommand(cli) {
  const skills = await lib("skills");
  // --root: the installed kit copy (the apm-flow package root) that shipped skills cite as <kit>.
  cli.print(cli.flag("--root") ? skills.PACKAGE_ROOT : skills.VERSION);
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
  settings: async (cli) => (await lib("cli/config")).settings(cli),
  override: async (cli) => (await lib("cli/config")).override(cli),
  pause: async (cli) => (await lib("cli/config")).pauseResume(cli),
  resume: async (cli) => (await lib("cli/config")).pauseResume(cli),
  defer: async (cli) => (await lib("cli/config")).defer(cli),
  undefer: async (cli) => (await lib("cli/config")).defer(cli),
  rules: async (cli) => (await lib("cli/config")).rules(cli),
  runtime: async (cli) => (await lib("cli/config")).runtime(cli),
  "follow-up": async (cli) => (await lib("cli/local")).followUp(cli),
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
  epic: async (cli) => (await lib("cli/github")).epic(cli),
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
  eva: async (cli) => (await lib("cli/eva")).evaCommand(cli),
  schedule: async (cli) => (await lib("cli/local")).schedule(cli),
  identity: async (cli) => (await lib("cli/identity")).identity(cli),
  hooks: async (cli) => (await lib("cli/local")).hooks(cli),
  memory: async (cli) => (await lib("cli/local")).memory(cli),
  lint: async (cli) => (await lib("cli/local")).lint(cli),
};

async function dispatch({ argv, env, cwd, stdout, stderr }) {
  const print = (...a) => void stdout.write(`${format(...a)}\n`);
  if (COMMANDS.includes(argv[0]) && !["help", "version"].includes(argv[0])) await checkArgs(argv[0], argv.slice(1), print);
  const parsed = (await lib("cli-args")).parseArgs(argv, (await lib("cli-flags")).FLAGS);
  const name = parsed.cmd ?? "help";
  if (!Object.hasOwn(COMMAND_TABLE, name)) fail(`Unknown command "${parsed.cmd}". Run apm-flow help.`);
  return COMMAND_TABLE[name](handlerContext({ parsed, env, cwd, stdout, stderr }));
}

// Runs one command in this process and returns its exit code. It reads only its own argv, env and cwd, writes only to
// the streams it is given, and never ends the process: bin/apm-flow.mjs passes the `process` values and exits with
// the result, and a test passes its own. A handler ends the command by returning a number, or by throwing the exit
// signal (cli.exit); a usage error (exit code 2) and any other error are written to stderr.
async function run({ argv, env, cwd, stdout, stderr }) {
  try {
    const code = await dispatch({ argv, env, cwd, stdout, stderr });
    return typeof code === "number" ? code : 0;
  } catch (e) {
    if (isCliExit(e)) return e.code;
    stderr.write(`${e?.message ?? e}\n`);
    return e?.exitCode ?? 1;
  }
}

export { run };
