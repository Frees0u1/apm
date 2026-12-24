// The signal a CLI handler throws to end the command with an exit code. `run` in bin/cli.mjs turns it into the return
// value, so no handler ends the process. A `catch` that could catch it rethrows it: `if (isCliExit(e)) throw e`.
export class CliExit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.name = "CliExit";
    this.code = code;
  }
}

export const isCliExit = (e) => e instanceof CliExit;
