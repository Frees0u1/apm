// Runs `apm-flow` in this process: `run` of bin/cli.mjs with its own argv, env and cwd, and with output collected as
// strings. No child process starts, so a test calls the CLI as fast as a function. Start the real CLI instead
// (bin/apm-flow.mjs) for what only the entry file does: the kit-intact guard and the exit-75 load path, reading
// stdin, process signals, and a command that starts apm-flow again (docs/development.md).
import { Writable } from "node:stream";
import { run } from "../bin/cli.mjs";

const collector = () => {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
};

// `env` and `cwd` default to the test process's own. Returns { code, stdout, stderr }.
export async function runCli(argv, { env = process.env, cwd = process.cwd() } = {}) {
  const out = collector();
  const err = collector();
  const code = await run({ argv, env, cwd, stdout: out.stream, stderr: err.stream });
  return { code, stdout: out.text(), stderr: err.text() };
}
