// One cold run of one tab, in a new process (run.mjs starts it). It opens the shell reads and the tab's reads together
// (cold: no warm worker, no cache), then opens the tab's reads a second time in the same process (warm). It prints one
// JSON object on stdout: { cold, warm, workers, log }. cold and warm map a read name to { ms, bytes } | { skipped } | { na } | { error }
// (bytes: the UTF-8 size of the JSON text of the RPC answer or of the first pushed event);
// workers is the number of live warm workers after the cold pass (-1: the root has no count) and log the first worker log lines.
//   node --experimental-strip-types scripts/bench-tabs/child.ts '<{"root","cli","repo","checkout","tab"}>'
import { performance } from "node:perf_hooks";
import { jsonBytes, Missing, openSession, type Target } from "./harness.ts";
import { readsOfTab, SHELL } from "./reads.mjs";
import { firstLine as first } from "../../shared/helpers.mjs";

type Result = { ms: number; bytes: number } | { skipped: string } | { na: string } | { error: string };

// What the machine cannot reach: no network, no GitHub sign-in. These reads are skipped, not failed (AC-5).
const OFFLINE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|fetch failed|could not resolve host|error connecting|network|offline|not logged in|gh auth login|sign(ed)?[ -]?out|GH_TOKEN|HTTP 401|bad credentials|not accessible by integration/i;

async function pass(reads: Record<string, () => Promise<unknown>>, names: string[]): Promise<Record<string, Result>> {
  const out: Record<string, Result> = {};
  const values: Record<string, unknown> = {};
  const t0 = performance.now();
  await Promise.all(names.map(async (name) => {
    try {
      const read = reads[name];
      if (!read) throw new Missing(`no read named ${name}`);
      values[name] = await read();
      out[name] = { ms: performance.now() - t0, bytes: 0 };
    } catch (e) {
      out[name] = e instanceof Missing ? { na: e.message } : OFFLINE.test(first(e)) ? { skipped: first(e) } : { error: first(e) };
    }
  }));
  // The bytes are counted after every read has its time, so the JSON work does not move a timing.
  for (const name of Object.keys(values)) (out[name] as { bytes: number }).bytes = jsonBytes(values[name]);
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
