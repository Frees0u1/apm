// A fake gh runner for the live intake tests. It keeps the issues in memory, so no test makes a network call or runs gh.
import assert from "node:assert/strict";

const SLUG = "acme/gadgets";

// `issues` is the list that the REST endpoint returns, newest first. `calls` records every call.
// `createFails` makes each `issue create` reject with that message. With `landOnFail` the issue still lands first (a lost reply).
export function fakeGh({ issues = [], createFails = null, landOnFail = false } = {}) {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, input: opts.input });
    if (args[0] === "api") {
      const page = Number(/[?&]page=(\d+)/.exec(args[1])[1]);
      return JSON.stringify(issues.slice((page - 1) * 100, page * 100));
    }
    assert.equal(args[0], "issue");
    const number = 1000 + issues.length;
    if (createFails && !landOnFail) throw new Error(createFails);
    issues.unshift({ number, title: args[args.indexOf("--title") + 1], body: opts.input, labels: args.filter((a, i) => args[i - 1] === "--label") });
    if (createFails) throw new Error(createFails);
    return `https://github.com/${SLUG}/issues/${number}\n`;
  };
  return { run, calls, issues, creates: () => calls.filter((c) => c.args[0] === "issue").length };
}
