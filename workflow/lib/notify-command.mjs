// `apm-flow notify log` and `apm-flow notify emit`. bin/cli.mjs passes its own option helpers.
// `emit` records one catalog notification and prints the channel it took. It never runs the `notify` command: the
// sender delivers a push itself (the board).
import { readNotifyLog, routeNotify } from "./notify.mjs";

const REF = /^(issue|pr):(\d+)$/;

// Parses the options of `emit` and records the notification. Returns the text to print. `dir` is the state directory,
// `repo` the `owner/name` slug or null.
export function notifyEmit(config, event, { dir, repo, vars, ref, key, json, fail, now = Date.now() }) {
  if (!event) fail("notify emit <event> --vars <json> [--ref issue:<n>|pr:<n>] [--key <k>] [--json]");
  let parsed = {};
  if (vars != null) {
    try {
      parsed = JSON.parse(vars);
    } catch {
      fail("--vars takes a JSON object");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("--vars takes a JSON object");
  }
  const m = ref == null ? null : REF.exec(ref);
  if (ref != null && !m) fail("--ref takes issue:<n> or pr:<n>");
  let out;
  try {
    out = routeNotify(config, event, parsed, { dir, key, now, repo, ref: m ? { kind: m[1], number: Number(m[2]) } : null });
  } catch (e) {
    return fail(e.message);
  }
  return json ? JSON.stringify(out) : out.channel ?? "collapsed";
}

const refOf = (e) => (e.ref ? `${e.ref.kind === "pr" ? "PR " : ""}#${e.ref.number}` : "-");

// `k` is the loaded kit (cli-kit.mjs). Returns the lines to print.
export function notifyCommand(sub, { ctx, stateDir, primaryRoot, repoSlug }, { option, flag, fail, positional }) {
  const { config } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  if (sub === "emit") {
    // Options first: they leave argv, so the event is the one word left.
    const o = { vars: option("--vars", null), ref: option("--ref", null), key: option("--key", undefined), json: flag("--json") };
    return [notifyEmit(config, positional(2)[0], { ...o, dir, repo: repoSlug(config.root), fail })];
  }
  const entries = readNotifyLog(dir);
  if (flag("--json")) return [JSON.stringify(entries, null, 2)];
  return entries.map((e) => `${new Date(e.at).toISOString()}  ${e.channel.padEnd(5)}  ${e.event}  ${e.repo ?? "-"}  ${refOf(e)}  ${e.title}: ${e.message}`);
}
