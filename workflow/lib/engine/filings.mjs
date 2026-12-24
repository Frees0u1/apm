// Held filings (spec: workflow/spec/engine.md, "Held filings"). A worker that runs `apm-flow request file` waits for the
// maintainer, but never blocks on it: the engine keeps a copy of the draft in its own record (filings.json), answers the
// agent at once, and files the issue itself with the bot identity after the maintainer approves. The record is not part
// of the run, so it outlives the run, its checkout and an engine restart.
import { firstLine } from "../../../shared/helpers.mjs";
import { applyDraftEdit, draftView, fileRequest, formatFile, loadUpstreamConfig, environment, readPackage, withEnvironment } from "../request.mjs";
import { PACKAGE_ROOT } from "../skills.mjs";
import { botGh } from "./publisher.mjs";
import { engineState } from "./state/index.mjs";

const KEEP_CLOSED = 50;
const invalid = (message, code = "INVALID_ANSWER") => Object.assign(new Error(message), { code });

export const filingId = (run, request) => `${run}:${request}`;
const edit = (state, fn) => state.doc("filings").update((doc) => ({ v: 1, filings: fn(doc?.filings ?? []) })).filings;
export const readFilings = (state) => state.doc("filings").get({ v: 1, filings: [] }).filings ?? [];
export const heldFilings = (state) => readFilings(state).filter((f) => f.status === "held");
export const readFiling = (state, run, request) => readFilings(state).find((f) => f.id === filingId(run, request)) ?? null;

// What the agent is told when the engine holds its filing.
export const HELD_TEXT = "The filing waits for the maintainer. The engine files it after approval. Continue your work and do not run `apm-flow request file` again for this draft.";
export const heldResponse = { behavior: "deny", message: HELD_TEXT };
export const unreadableResponse = (error) => ({ behavior: "deny", message: `The engine cannot read this filing: ${error}. Write the draft to a JSON file inside your working directory and run \`apm-flow request file --file <path>\` with no shell expansion, or pass --title and --body inline.` });

// Records a held filing: { run, request, role, provider, model, ref, subject, rule, repo, upstream, noEnv, requestId, draft }.
// `draft` is the whole draft the command would file (fileRequest's input). One record per run and request.
export function holdFiling(state, rec, now = Date.now()) {
  const id = filingId(rec.run, rec.request);
  const at = new Date(now).toISOString();
  const entry = { ...rec, id, at, status: "held", facts: draftView(rec.draft, rec.repo) };
  edit(state, (all) => {
    const kept = all.filter((f) => f.id !== id);
    const closed = kept.filter((f) => f.status !== "held").slice(-KEEP_CLOSED);
    return [...kept.filter((f) => f.status === "held"), ...closed, entry];
  });
  state.events.append({ kind: "filing.held", run: rec.run, request: rec.request, role: rec.role, issue: rec.ref?.issue ?? null, repo: rec.repo, upstream: rec.upstream, subject: rec.subject }, now);
  return entry;
}

// The ask the board and `engine asks` list for a held filing (the existing Ask shape).
export const filingAsk = (f) => ({ run: f.run, request: f.request, role: f.role, provider: f.provider ?? null, model: f.model ?? null, ref: f.ref ?? null, cwd: null, agentId: null, subject: f.subject, rule: f.rule, pattern: null, at: f.at, held: "intake-file", draft: f.facts, ...(f.deliveryError ? { deliveryError: f.deliveryError } : {}) });

const close = (state, id, patch) => {
  let out = null;
  edit(state, (all) => all.map((f) => (f.id === id ? (out = { ...f, ...patch }) : f)));
  return out;
};

// The gh runner the engine files with: the bot identity, in the shape fileRequest takes: (args, input) -> output.
async function runnerOf(engine) {
  if (engine.filingGh) return engine.filingGh();
  const g = await botGh(engine.config);
  return (args, input) => (input === undefined ? g.gh(...args) : g.ghInput(args, input));
}

// Files the held filing with the bot identity. Safe to repeat: the stored request id marks the issue it creates, and
// fileRequest finds an issue that has the marker instead of creating a second one.
async function fileHeld(engine, f) {
  const gh = await runnerOf(engine);
  let config = engine.config;
  let draft = f.draft;
  if (f.upstream) {
    config = loadUpstreamConfig(gh, f.repo, engine.config.root);
    if (!f.noEnv) draft = { ...draft, body: withEnvironment(draft.body, environment(readPackage(PACKAGE_ROOT).version)) };
  }
  return fileRequest(draft, { gh, config, repo: f.repo, upstream: f.upstream, requestId: f.requestId, since: f.since });
}

// The maintainer's (or the supervisor's) answer to a held filing, with no agent in the loop: the run may have ended.
// `once` files the issue (an `edit` of title, type, labels or body goes over the stored draft first); `deny` closes the
// record and tells nobody. A repeated `once` on a filed record returns the same result and files nothing.
// Throws NOT_PENDING for a closed record, INVALID_ANSWER, INVALID_DRAFT, or FILING_FAILED (the record stays held with a
// `deliveryError`, and the same answer can be given again).
export async function answerFiling(engine, f, answer, { by, note = null, draft = null }) {
  if (answer !== "once" && answer !== "deny") throw invalid("a filing is answered once or denied; there is no grant for it");
  if (draft != null && answer !== "once") throw invalid("an edited draft goes only with once, on a held filing");
  const result = (extra = {}) => ({ run: f.run, request: f.request, answer, grant: null, filing: true, ...extra });
  if (f.status === "filed" && answer === "once") return result({ number: f.number, url: f.url ?? null, again: true });
  if (f.status !== "held") throw Object.assign(new Error(`the filing ${f.id} was already ${f.status}`), { code: "NOT_PENDING" });
  if (answer === "deny") return declineFiling(engine, f, { by, note }, result);
  return fileFiling(engine, f, { by, draft }, result);
}

function declineFiling(engine, f, { by, note }, result) {
  const st = engineState(engine);
  const now = engine.now();
  close(st, f.id, { status: "declined", by, note, closedAt: new Date(now).toISOString() });
  st.events.append({ kind: "filing.declined", run: f.run, request: f.request, by, note, issue: f.ref?.issue ?? null, repo: f.repo }, now);
  return result();
}

async function fileFiling(engine, f, { by, draft }, result) {
  const st = engineState(engine);
  const now = engine.now();
  let cur = f;
  if (draft != null) {
    const next = applyDraftEdit(f.draft, draft);
    cur = close(st, f.id, { draft: next, facts: draftView(next, f.repo) });
  }
  let res;
  try {
    res = await fileHeld(engine, cur);
  } catch (e) {
    res = { ok: false, errors: [firstLine(e)] };
  }
  if (!Number.isInteger(res.number)) {
    const message = (res.errors ?? []).join("; ") || "the filing failed";
    close(st, f.id, { deliveryError: { message, at: new Date(now).toISOString() } });
    throw invalid(`the engine could not file the issue: ${message}`, "FILING_FAILED");
  }
  close(st, f.id, { status: "filed", number: res.number, url: res.url ?? null, by, deliveryError: null, closedAt: new Date(now).toISOString() });
  st.events.append({ kind: "filing.filed", run: f.run, request: f.request, by, issue: f.ref?.issue ?? null, repo: f.repo, filed: res.number, differences: res.differences?.length ?? 0 }, now);
  return result({ number: res.number, url: res.url ?? null, text: formatFile(res) });
}
