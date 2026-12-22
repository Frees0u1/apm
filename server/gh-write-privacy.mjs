import fs from "node:fs";
import { assertPublicText } from "./github-privacy.mjs";

// Inspect text on the ordinary gh publication paths. Unknown input streams and binary
// uploads are refused because this check cannot inspect their content safely.
const readTextFile = (name) => {
  const stat = fs.statSync(name);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("unsupported file");
  return fs.readFileSync(name);
};
// The subcommand is the first argument after the command that is not a flag. The value of
// -R/--repo is skipped. Anything that cannot be parsed gives undefined and counts as a write.
const subcommand = (args) => {
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-R" || args[i] === "--repo") { i++; continue; }
    if (!args[i].startsWith("-")) return args[i];
  }
};
const READ_ACTIONS = ["view", "list", "diff", "checks", "status"];
const GIST_READ_ACTIONS = ["view", "list", "clone"];
export function checkGhWrite(args, { readFile = readTextFile, input } = {}) {
  const cmd = args[0], action = subcommand(args);
  if (cmd === "gist" && !GIST_READ_ACTIONS.includes(action)) throw new Error("GitHub publication refused: gist publication requires local privacy review.");
  if (cmd === "release" && ["upload", "create"].includes(action)) throw new Error("GitHub publication refused: upload requires local privacy review.");
  const mutation = cmd === "api"
    ? args.some((x, i) => (x === "-X" || x === "--method") && args[i + 1] !== "GET") || args.some(x => /^-X(?!GET$).+|^--method=(?!GET$)|^-[fF]|^--(?:field|raw-field|input)(?:=|$)/.test(x))
    : cmd === "issue" || cmd === "pr" ? !READ_ACTIONS.includes(action)
    : cmd === "repo" ? action === "edit"
    : cmd === "label" ? ["create", "edit"].includes(action)
    : cmd === "release" && action === "edit";
  if (!mutation) return;
  if (cmd !== "api" && args.some(x => ["--editor", "-e", "--web", "-w", "--fill", "--fill-first", "--fill-verbose"].includes(x))) {
    throw new Error("GitHub publication refused: interactive or generated text cannot be privacy checked.");
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // Outside gh api, -F is a body file; only gh api uses -F for key=value fields.
    const api = cmd === "api";
    const bodyFile = (api ? ["--body-file", "-F", "--field", "--input"] : ["--body-file", "--notes-file", "-F", "--input"]).includes(arg);
    const inlineFile = (api ? /^(?:--body-file|--input)=(.+)$/ : /^(?:--body-file|--notes-file|--input)=(.+)$|^-F(.+)$/).exec(arg);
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
