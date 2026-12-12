// Draws the issue lifecycle: workflow/spec/states.md against the code, every edge marked.
// Usage: npm run state-chart [-- --out <file>]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_TRANSITIONS } from "../shared/contracts.ts";
import { boardExceptions, chart, codeTransitions, parseSpecDiagram } from "../workflow/lib/lifecycle.mjs";

const root = join(import.meta.dirname, "..");
const md = readFileSync(join(root, "workflow", "spec", "states.md"), "utf8");
const out = chart(parseSpecDiagram(md), codeTransitions(BOARD_TRANSITIONS), boardExceptions(md));
const at = process.argv.indexOf("--out");
if (at > 0 && process.argv[at + 1]) writeFileSync(process.argv[at + 1], out);
else process.stdout.write(out);
