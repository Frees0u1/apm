// One cold run of one tab, in a new process (run.mjs starts it). It opens the shell reads and the tab's reads together
// (cold: no warm worker, no cache), then opens the tab's reads a second time in the same process (warm). It prints one
// JSON object on stdout: { cold, warm, workers, log }. cold and warm map a read name to { ms } | { skipped } | { na } | { error };
// workers is the number of live warm workers after the cold pass (-1: the root has no count) and log the first worker log lines.
//   node --experimental-strip-types scripts/bench-tabs/child.ts '<{"root","cli","repo","checkout","tab"}>'
import { performance } from "node:perf_hooks";
import { Missing, openSession, type Target } from "./harness.ts";
import { readsOfTab, SHELL } from "./reads.mjs";

type Result = { ms: number } | { skipped: string } | { na: string } | { error: string };

// What the machine cannot reach: no network, no GitHub sign-in. These reads are skipped, not failed (AC-5).
const OFFLINE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|fetch failed|could not resolve host|error connecting|network|offline|not logged in|gh auth login|sign(ed)?[ -]?out|GH_TOKEN|HTTP 401|bad credentials|not accessible by integration/i;

const first = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

async function pass(reads: Record<string, () => Promise<void>>, names: string[]): Promise<Record<string, Result>> {
  const out: Record<string, Result> = {};
  const t0 = performance.now();
  await Promise.all(names.map(async (name) => {
    try {
      const read = reads[name];
      if (!read) throw new Missing(`no read named ${name}`);
      await read();
      out[name] = { ms: performance.now() - t0 };
    } catch (e) {
      out[name] = e instanceof Missing ? { na: e.message } : OFFLINE.test(first(e)) ? { skipped: first(e) } : { error: first(e) };
    }
  }));
  return out;
}

const target = JSON.parse(process.argv[2]) as Target & { tab: string };
let session;
try {
  session = await openSession(target);
} catch (e) {
  // A root that lacks a module the harness needs: every read of the side is n/a.
  process.stdout.write(`${JSON.stringify({ fatal: { na: e instanceof Missing, message: first(e) } })}\n`);
  process.exit(0);
}
try {
  const tab = readsOfTab(target.tab).map((r) => r.name);
  const shell = SHELL.map((r) => r.name);
  const names = target.tab === "Shell" ? shell : [...new Set([...shell, ...tab])];
  const cold = await pass(session.readsOf, names);
  // Read after the cold pass: a worker that served the reads is alive, one that failed is gone and its reads fell back.
  const workers = session.workers();
  const warm = await pass(session.readsOf, target.tab === "Shell" ? shell : tab);
  process.stdout.write(`${JSON.stringify({ cold, warm, workers, log: session.log.slice(0, 3) })}\n`);
} finally {
  session.stop();
}
process.exit(0);
