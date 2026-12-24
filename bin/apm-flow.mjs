#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI entry. `apm-flow help` lists the commands; the commands are in ./cli.mjs.
// ESM loads a whole static import graph before any module runs. So this file imports only the guard, which records the
// package folder first, and loads the CLI with a dynamic import. A load that fails or a package that was replaced in
// between exits with the install-in-progress code before any command acts (workflow/spec/engine.md, Quiesce).
import { assertKitIntact, exitOnLoadFailure } from "../workflow/lib/kit-intact.mjs";

const cli = await import("./cli.mjs").catch(exitOnLoadFailure);
assertKitIntact();
const code = await cli.run({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdout: process.stdout, stderr: process.stderr });
// A write to a pipe can be asynchronous: process.exit would drop what is still buffered and cut a long output short.
// An empty write ends after every earlier write, so the exit comes when both streams are flushed.
const flushed = (stream) => new Promise((resolve) => stream.write("", resolve));
await flushed(process.stdout);
await flushed(process.stderr);
process.exit(code);
