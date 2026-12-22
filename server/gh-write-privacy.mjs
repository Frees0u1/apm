import fs from "node:fs";
import { assertPublicText } from "./github-privacy.mjs";

// Inspect text on the ordinary gh publication paths. Unknown input streams and binary
// uploads are refused because this check cannot inspect their content safely.
const readTextFile = (name) => {
  const stat = fs.statSync(name);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("unsupported file");
  return fs.readFileSync(name);
};
// The subcommand is the first argument after the command. Only -R/--repo (and its value) may
// come before it. Any other flag before it could take the next argument as its value, so the
// parse fails closed: it gives undefined, and undefined counts as a write.
const subcommand = (args) => {
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "-R" || a === "--repo") { i++; continue; }
    if (/^-R.+|^--repo=/.test(a)) continue;
    return a.startsWith("-") ? undefined : a;
  }
};
const READ_ACTIONS = ["view", "list", "diff", "checks", "status"];
const GIST_READ_ACTIONS = ["view", "list", "clone"];
const PROJECT_READ_ACTIONS = ["view", "list", "item-list", "field-list"];
// Write actions of the other commands that publish text.
const WRITE_ACTIONS = { repo: ["edit", "create"], label: ["create", "edit"], release: ["edit"], variable: ["set"], secret: ["set"], workflow: ["run"] };
const refuse = (why) => new Error(`GitHub publication refused: ${why}`);
export function checkGhWrite(args, { readFile = readTextFile, input } = {}) {
  const cmd = args[0], action = subcommand(args);
  if (cmd === "gist" && !GIST_READ_ACTIONS.includes(action)) throw refuse("gist publication requires local privacy review.");
  if (cmd === "release" && (action === undefined || ["upload", "create"].includes(action))) throw refuse("upload requires local privacy review.");
  if (cmd === "alias" && (action === undefined || ["set", "import"].includes(action))) throw refuse("an alias can hide a publish command from the check.");
  if (cmd === "extension" && (action === undefined || ["install", "exec"].includes(action))) throw refuse("an extension cannot be privacy checked.");
  if (cmd === "repo" && (action === undefined || action === "create") && args.some(x => /^--(?:push|source)(?:=|$)/.test(x))) throw refuse("upload requires local privacy review.");
  const mutation = cmd === "api"
    ? args.some((x, i) => (x === "-X" || x === "--method") && args[i + 1] !== "GET") || args.some(x => /^-X(?!GET$).+|^--method=(?!GET$)|^-[fF]|^--(?:field|raw-field|input)(?:=|$)/.test(x))
    : cmd === "issue" || cmd === "pr" ? !READ_ACTIONS.includes(action)
    : cmd === "project" ? !PROJECT_READ_ACTIONS.includes(action)
    : cmd in WRITE_ACTIONS && (action === undefined || WRITE_ACTIONS[cmd].includes(action));
  if (!mutation) return;
  if (cmd !== "api" && args.some(x => ["--editor", "-e", "--web", "-w", "--fill", "--fill-first", "--fill-verbose"].includes(x))) {
    throw new Error("GitHub publication refused: interactive or generated text cannot be privacy checked.");
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // Outside gh api, -F is a body file; only gh api uses -F for key=value fields.
    const api = cmd === "api";
    // A short-flag group such as -dF takes the file from the text after F, or from the next argument.
    const bodyFile = api ? ["--body-file", "-F", "--field", "--input"].includes(arg)
      : ["--body-file", "--notes-file", "--env-file", "--input"].includes(arg) || /^-[A-Za-z]*F$/.test(arg);
    const inlineFile = (api ? /^(?:--body-file|--input)=(.+)$/ : /^(?:--body-file|--notes-file|--env-file|--input)=(.+)$|^-[A-Za-z]*?F(.+)$/).exec(arg);
    const inlineField = api ? /^(?:-F|--field=)(.+)$/.exec(arg) : null;
    if (!bodyFile && !inlineFile && !inlineField) assertPublicText(arg);
    let name = bodyFile ? args[++i] : inlineFile ? inlineFile[1] ?? inlineFile[2] : inlineField?.[1];
    if (!name) continue;
    const field = api && (arg === "-F" || arg === "--field" || !!inlineField);
    if (field && !name.includes("=@")) { assertPublicText(name); continue; }
    if (field) name = name.slice(name.indexOf("=@") + 2);
    if (name === "-" && input === undefined) throw new Error("GitHub publication refused: input stream cannot be privacy checked.");
    if (name.includes("\0")) throw new Error("GitHub publication refused: invalid file.");
    let content;
    try { content = name === "-" ? input : readFile(name); } catch { throw new Error("GitHub publication refused: cannot inspect input file."); }
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (data.includes(0)) throw new Error("GitHub publication refused: binary input requires local privacy review.");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch { throw new Error("GitHub publication refused: binary input requires local privacy review."); }
    assertPublicText(text);
  }
}
