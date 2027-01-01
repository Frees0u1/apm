// Eva intake intent journal: safe publication of one proposal as an issue (workflow/spec/report.md, "Intake journal").
// An experiment module. It asks the gate before each read and write, saves the intent before each publisher call, and
// reconciles by proposal key before any retry. It makes no network call and runs no gh: the caller gives the publisher.
// It imports intake.mjs for the eligibility check only. intake.mjs stays pure and imports no gate.
import fs from "node:fs";
import path from "node:path";
import { experimentDir } from "../../../workflow/lib/eva-gate.mjs";
import { atomicWrite, guardWrite } from "../fsutil.mjs";
import { checkIntake } from "./intake.mjs";

export const JOURNAL_VERSION = 1;
export const JOURNAL_KIND = "eva.intake-journal";
export const JOURNAL_FILE = "journal.json";
export const PAUSE_KIND = "eva.intake-pause";
export const PAUSE_FILE = "paused.json";
export const SIMULATED_KIND = "eva.intake-simulated";
export const SIMULATED_FILE = "simulated.json";
export const DEFAULT_MAX_ATTEMPTS = 2;
export const MAX_ATTEMPTS_LIMIT = 3;
const SINCE_MARGIN_MS = 3_600_000;

const STATES = new Set(["intent", "published"]);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Asks the gate and the signal. Returns the folder. Throws the gate's reason on a no, or the abort reason.
function allowed({ env, slug, signal }) {
  signal?.throwIfAborted();
  return experimentDir({ env, slug, capability: "issueIntake" });
}

// Reads one JSON file of the folder. A missing file gives null. A damaged file, or a file of another repository, throws.
function readJson(dir, slug, file, kind, check) {
  const target = guardWrite(dir, path.join(dir, file));
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  const bad = (why) => new Error(`${file} is damaged (${why}). Move the file away to start again.`);
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw bad("not-json");
  }
  if (!isObject(rec) || rec.kind !== kind || rec.v !== JOURNAL_VERSION) throw bad("bad-header");
  if (rec.repository !== slug) throw new Error(`${file} belongs to ${String(rec.repository)}, not to ${slug}. Refused: two repositories share this folder key.`);
  check(rec, bad);
  return rec;
}

// Writes one file. The gate and the signal are asked again just before the rename, so that a revocation or an abort during the
// write leaves the old file and no temp file.
function writeJson({ env, slug, signal, io = {} }, file, rec) {
  const dir = allowed({ env, slug, signal });
  const rename = io.rename ?? fs.renameSync;
  atomicWrite(dir, file, `${JSON.stringify(rec)}\n`, {
    ...io,
    rename: (from, to) => {
      allowed({ env, slug, signal });
      rename(from, to);
    },
  });
}

function checkJournal(rec, bad) {
  if (!Array.isArray(rec.entries)) throw bad("entries");
  rec.entries.forEach((e, i) => {
    if (!isObject(e) || typeof e.key !== "string" || typeof e.fingerprint !== "string" || !STATES.has(e.state)) throw bad(`entries[${i}]`);
    if (!Number.isSafeInteger(e.attempts) || e.attempts < 0) throw bad(`entries[${i}].attempts`);
    if (e.issue !== null && !Number.isSafeInteger(e.issue)) throw bad(`entries[${i}].issue`);
    if (e.state === "published" && e.issue === null) throw bad(`entries[${i}].issue`);
    if (!isObject(e.evidence) || !["issues", "prs"].every((k) => Array.isArray(e.evidence[k]) && e.evidence[k].every((x) => typeof x === "string"))) throw bad(`entries[${i}].evidence`);
  });
}

const emptyJournal = (slug) => ({ v: JOURNAL_VERSION, kind: JOURNAL_KIND, repository: slug, entries: [] });
// The channel selects the files. The live channel has its own files, so that simulated issue numbers never enter the live
// lineage or the live reconciliation.
export const LIVE_JOURNAL_FILE = "live-journal.json";
export const LIVE_PAUSE_FILE = "live-paused.json";
export function filesOf(channel = "simulated") {
  if (channel === "simulated") return { journal: JOURNAL_FILE, pause: PAUSE_FILE };
  if (channel === "live") return { journal: LIVE_JOURNAL_FILE, pause: LIVE_PAUSE_FILE };
  throw new Error(`the channel is "simulated" or "live", not ${JSON.stringify(channel)}`);
}

const loadJournal = (dir, slug, files) => readJson(dir, slug, files.journal, JOURNAL_KIND, checkJournal) ?? emptyJournal(slug);
const loadPause = (dir, slug, files) =>
  readJson(dir, slug, files.pause, PAUSE_KIND, (rec, bad) => {
    if (typeof rec.key !== "string" || typeof rec.reason !== "string" || typeof rec.at !== "string") throw bad("fields");
  });

// The journal of one granted repository. A missing file is an empty journal.
export function readJournal({ env = process.env, slug, signal, channel } = {}) {
  return loadJournal(allowed({ env, slug, signal }), slug, filesOf(channel));
}

// The pause record, or null when no pause stands.
export function readPause({ env = process.env, slug, signal, channel } = {}) {
  return loadPause(allowed({ env, slug, signal }), slug, filesOf(channel));
}

// The issue for one proposal. Pure. The exact GitHub markers belong to the live publisher.
export function issueDraft(proposal) {
  const { key, fingerprint, detector, class: cls } = proposal;
  return {
    key,
    fingerprint,
    title: `Eva: ${detector} finding ${cls} (${key})`,
    body: [
      `Eva found this with the ${detector} detector (class ${cls}).`,
      `Proposal key: ${key}`,
      `Fingerprint: ${fingerprint}`,
      "",
      "Acceptance criteria:",
      "- [ ] A regression test fails before the fix and passes after it.",
    ].join("\n"),
    priority: "P3",
    origin: "eva",
  };
}

const evidenceIds = (e) => [...e.evidence.issues, ...e.evidence.prs];

// The published issues as lineage entries for checkIntake. Each issue is Eva's, and it links to the evidence of its proposal.
export function journalLineage(journal) {
  return journal.entries.filter((e) => e.state === "published").map((e) => ({ id: `issue-${e.issue}`, origin: "eva", links: evidenceIds(e) }));
}

// The issues of the journal as open generated P3 work for checkIntake. An intent entry counts too: its create may have landed
// before a crash. `except` leaves one key out: the key that the run itself publishes.
export function journalOpenWork(journal, { except = null } = {}) {
  return journal.entries.filter((e) => e.key !== except).map((e) => ({ key: e.key, priority: "P3", origin: "generated" }));
}

function resolveAttempts(given) {
  if (given == null) return DEFAULT_MAX_ATTEMPTS;
  if (!Number.isSafeInteger(given) || given < 1 || given > MAX_ATTEMPTS_LIMIT) throw new Error(`maxAttempts must be an integer from 1 to ${MAX_ATTEMPTS_LIMIT}`);
  return given;
}

// Publishes one proposal through `publisher` ({ findByKey(key, { signal }), create(draft, { signal }) }).
// The publisher must meet two rules. `findByKey` sees every issue that `create` made, at once, with no search delay. A `create`
// that rejected never makes an issue later. Without both rules a retry can make a second issue for one key.
// `recheck()` gives the input of checkIntake, without the journal's own open work and lineage. It runs before each attempt.
// Returns { status: "published", issue, ... }, { status: "paused", reason }, or { status: "ineligible", reason }.
// Throws when the gate says no or the signal aborts. An intent entry stays in the journal, and the next run reconciles it first.
export async function publishProposal({ env = process.env, slug, proposal, publisher, recheck, clock = Date.now, maxAttempts, signal, io, channel } = {}) {
  const max = resolveAttempts(maxAttempts);
  const files = filesOf(channel);
  if (!isObject(proposal) || typeof proposal.key !== "string" || typeof proposal.fingerprint !== "string" || !isObject(proposal.evidence)) throw new Error("a proposal is required");
  if (typeof publisher?.findByKey !== "function" || typeof publisher?.create !== "function" || typeof recheck !== "function") throw new Error("a publisher and a recheck function are required");
  return new Publication({ ctx: { env, slug, signal, io }, files, proposal, publisher, recheck, clock, max }).run();
}

// The state of one publishProposal call. Each method is one step of the spec.
class Publication {
  constructor({ ctx, files, proposal, publisher, recheck, clock, max }) {
    Object.assign(this, { ctx, files, proposal, publisher, recheck, clock, max, key: proposal.key });
    this.journal = null;
    this.entry = null;
  }

  iso() {
    return new Date(this.clock()).toISOString();
  }

  freshEvidence() {
    const { issues, prs } = this.proposal.evidence;
    return { issues: [...issues], prs: [...prs] };
  }

  // Writes this key's entry into the journal file, and keeps the copy in memory in step.
  save(entry) {
    this.journal = { ...this.journal, entries: [...this.journal.entries.filter((e) => e.key !== this.key), entry] };
    writeJson(this.ctx, this.files.journal, this.journal);
    this.entry = entry;
  }

  pause(reason) {
    writeJson(this.ctx, this.files.pause, { v: JOURNAL_VERSION, kind: PAUSE_KIND, repository: this.ctx.slug, at: this.iso(), key: this.key, reason });
    return { status: "paused", key: this.key, reason, standing: false };
  }

  record(issue) {
    const now = this.iso();
    const base = this.entry ?? { key: this.key, fingerprint: this.proposal.fingerprint, attempts: 0, intentAt: now, evidence: this.freshEvidence() };
    this.save({ ...base, state: "published", issue, updatedAt: now });
    return { status: "published", key: this.key, issue, reused: false };
  }

  // Asks the publisher by key: { issue: <n> | null }, or { failed } when the answer is uncertain. An abort is rethrown.
  async lookup() {
    // The grant and the signal, again: a revocation while create ran stops the run before the publisher is asked once more.
    allowed(this.ctx);
    try {
      // `since` is a hint for a publisher that reads a list: no issue of this key can be older than the intent, less a margin for clock skew.
      const intentMs = Date.parse(this.entry?.intentAt ?? "");
      const since = Number.isFinite(intentMs) ? new Date(intentMs - SINCE_MARGIN_MS).toISOString() : undefined;
      const r = await this.publisher.findByKey(this.key, { signal: this.ctx.signal, since });
      if (r === null) return { issue: null };
      // An answer that is neither null nor an issue number is not "not found": it is uncertain.
      if (!Number.isSafeInteger(r?.issue)) return { failed: "the publisher gave an unreadable answer" };
      return { issue: r.issue };
    } catch (e) {
      if (this.ctx.signal?.aborted) throw e;
      return { failed: e?.message ?? String(e) };
    }
  }

  // The result of a lookup as an outcome of the run, or null when the issue does not exist. `why` starts the pause reason.
  async reconcile(why) {
    const r = await this.lookup();
    if (r.failed !== undefined) return this.pause(`${why}findByKey failed: ${r.failed}`);
    return r.issue === null ? null : this.record(r.issue);
  }

  // The grant, the eligibility and the capacity, again. Returns a stop outcome, or null when the key may go on.
  async recheckEligible() {
    const { slug, signal } = this.ctx;
    this.journal = loadJournal(allowed(this.ctx), slug, this.files);
    this.entry = this.journal.entries.find((e) => e.key === this.key) ?? this.entry;
    const input = await this.recheck();
    signal?.throwIfAborted();
    const result = checkIntake({ ...input, openWork: [...(input?.openWork ?? []), ...journalOpenWork(this.journal, { except: this.key })], lineage: [...(input?.lineage ?? []), ...journalLineage(this.journal)] });
    if (result.eligible.some((p) => p.key === this.key)) return null;
    return { status: "ineligible", key: this.key, reason: result.rejections.find((r) => r.key === this.key)?.reason ?? "not-in-proposals" };
  }

  // One attempt: the intent first, then create. Returns an outcome, or null when a retry may follow.
  async attempt() {
    const now = this.iso();
    this.save({
      key: this.key,
      fingerprint: this.proposal.fingerprint,
      state: "intent",
      attempts: (this.entry?.attempts ?? 0) + 1,
      intentAt: this.entry?.intentAt ?? now,
      updatedAt: now,
      issue: null,
      evidence: this.entry?.evidence ?? this.freshEvidence(),
    });
    let made;
    try {
      made = await this.publisher.create(issueDraft(this.proposal), { signal: this.ctx.signal });
      if (!made || !Number.isSafeInteger(made.issue)) throw new Error("the publisher gave no issue number");
    } catch (e) {
      if (this.ctx.signal?.aborted) throw e;
      // A timeout, an error or a lost reply: the issue may exist. Ask by key before any retry.
      return this.reconcile(`create failed (${e?.message ?? String(e)}) and `);
    }
    return this.record(made.issue);
  }

  async run() {
    const { slug } = this.ctx;
    const dir = allowed(this.ctx);
    const standing = loadPause(dir, slug, this.files);
    if (standing) return { status: "paused", key: this.key, reason: `paused: ${standing.reason}`, standing: true };
    this.journal = loadJournal(dir, slug, this.files);
    this.entry = this.journal.entries.find((e) => e.key === this.key) ?? null;
    if (this.entry?.state === "published") return { status: "published", key: this.key, issue: this.entry.issue, reused: true };
    // An intent from an earlier run: the create may have landed. Ask before anything else.
    if (this.entry) {
      const found = await this.reconcile("");
      if (found) return found;
      // No pause stands, and the lookup says the issue does not exist. Attempts that are used up come from a pause that a
      // maintainer cleared, or from a run that stopped on its last attempt with no pause. Both get a new set of attempts.
      if (this.entry.attempts >= this.max) this.save({ ...this.entry, attempts: 0, updatedAt: this.iso() });
    }
    for (;;) {
      const attempts = this.entry?.attempts ?? 0;
      if (attempts >= this.max) return this.pause(`no create attempt is left (${attempts} of ${this.max}) and the issue is not found`);
      const stop = await this.recheckEligible();
      if (stop) return stop;
      const outcome = await this.attempt();
      if (outcome) return outcome;
    }
  }
}

// A persistent, offline publisher. Its issues live in simulated.json under the issueIntake folder, so that reconciliation also
// works after a restart. Each call asks the gate first. It makes no network call and runs no gh.
export function createSimulatedPublisher({ env = process.env, slug, io } = {}) {
  const check = (rec, bad) => {
    if (!Number.isSafeInteger(rec.next) || rec.next < 1 || !Array.isArray(rec.issues)) throw bad("fields");
    rec.issues.forEach((x, i) => {
      if (!isObject(x) || !Number.isSafeInteger(x.number) || typeof x.key !== "string") throw bad(`issues[${i}]`);
    });
  };
  const load = (dir) => readJson(dir, slug, SIMULATED_FILE, SIMULATED_KIND, check) ?? { v: JOURNAL_VERSION, kind: SIMULATED_KIND, repository: slug, next: 1, issues: [] };
  return {
    async findByKey(key, { signal } = {}) {
      const dir = allowed({ env, slug, signal });
      const hit = load(dir).issues.find((x) => x.key === key);
      return hit ? { issue: hit.number } : null;
    },
    async create(draft, { signal } = {}) {
      const dir = allowed({ env, slug, signal });
      const state = load(dir);
      const number = state.next;
      writeJson({ env, slug, signal, io }, SIMULATED_FILE, { ...state, next: number + 1, issues: [...state.issues, { number, key: draft.key, title: draft.title, createdAt: new Date().toISOString() }] });
      return { issue: number };
    },
  };
}
