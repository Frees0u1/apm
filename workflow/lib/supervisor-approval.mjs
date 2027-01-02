// Whether a maintainer approved one commit of a PR, and whether older change requests are cleared. `supervisor approve`,
// the supervisor's review event and the supervisor ack confirmation share these rules.
import { firstLine } from "../../shared/helpers.mjs";
import { isMaintainer } from "./protocol.mjs";
import { reportDetails } from "./report.mjs";

const HEX_SHA = /^[0-9a-f]{7,40}$/i;
const NEGATED_RESPECTED = /\b(?:not|no|never|partially|partly|incompletely|barely|not\s+yet|not\s+fully|not\s+all)\s+respected\b|\b(?:unrespected|disrespected)\b|\brespected\s+or\s+not\b|\brespected\s*[:=?-]\s*(?:no|false)\b|\b(?:not|no)\s+(?:addressed|resolved|fixed)\b/i;

// `reviews` are `{ login, state, commit }` rows in submission order (state is GitHub's review state). Only a maintainer's
// Approve or Request-changes review on commit `head` counts; the newest one decides (merge.mjs approvalOf).
export function approvedOnHead(reviews, head, maintainers) {
  const mine = (reviews || []).filter((r) => r.commit === head && ["APPROVED", "CHANGES_REQUESTED"].includes(r.state) && isMaintainer(r.login, maintainers));
  return mine.at(-1)?.state === "APPROVED";
}

// The same rows from a snapshot PR (`reviewItems`: `approved`/`changes` flags, ordered by time).
export function snapshotReviews(pr) {
  return (pr?.reviewItems || [])
    .filter((r) => r.approved || r.changes)
    .map((r) => ({ login: r.login, state: r.approved ? "APPROVED" : "CHANGES_REQUESTED", commit: r.commit }));
}

function pickStr(a, b, fallback = null) {
  if (typeof a === "string") return a;
  if (typeof b === "string") return b;
  return fallback;
}

function normalizeReview(raw) {
  if (!raw || typeof raw !== "object") return null;
  const login = pickStr(raw.login, raw.user?.login, "");
  const bot = raw.bot === true || raw.user?.type === "Bot" || login.endsWith("[bot]");
  const state = typeof raw.state === "string" ? raw.state : "";
  const commit = pickStr(raw.commit, raw.commit_id, null);
  const submittedAt = pickStr(raw.submittedAt, raw.submitted_at, null);
  const body = typeof raw.body === "string" ? raw.body : "";
  const id = raw.id != null ? String(raw.id) : null;
  return { id, login, bot, state, commit: commit || null, submittedAt: submittedAt || null, body };
}

function parseReviewsOutput(prNum, raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`PR #${prNum} reviews could not be parsed: ${firstLine(e)}`, { cause: e });
    }
    if (!Array.isArray(parsed)) throw new Error(`PR #${prNum} reviews could not be parsed: expected array`);
    const flat = parsed.length > 0 && Array.isArray(parsed[0]) ? parsed.flat() : parsed;
    return flat.map(normalizeReview).filter(Boolean);
  }
  const rows = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (e) {
        throw new Error(`PR #${prNum} reviews could not be parsed: ${firstLine(e)}`, { cause: e });
      }
      const norm = normalizeReview(parsed);
      if (norm) rows.push(norm);
    } else {
      const [login = "", state = "", commit = ""] = line.split("\t");
      rows.push({ id: null, login, bot: login.endsWith("[bot]"), state, commit: commit || null, submittedAt: null, body: "" });
    }
  }
  return rows;
}

// Reads every page of a PR's reviews as normalized objects `{ id, login, bot, state, commit, submittedAt, body }`.
// Keeps compatibility with TSV mocks from older callers and tests. A failed read or parse throws (fail closed).
export function livePrReviews(prNum, slug, ghExec) {
  let out;
  try {
    out = ghExec([
      "api",
      `repos/${slug}/pulls/${prNum}/reviews`,
      "--paginate",
      "--jq",
      ".[] | {id: .id, login: .user.login, bot: (.user.type == \"Bot\"), state: .state, commit: .commit_id, submittedAt: .submitted_at, body: (.body // \"\")} | @json",
    ]);
  } catch (e) {
    throw new Error(`PR #${prNum} reviews could not be read: ${firstLine(e)}`, { cause: e });
  }
  return parseReviewsOutput(prNum, out);
}

// True when a maintainer's newest Approve/Request-changes review on commit `head` is an approval. Reads every page
// of the PR's reviews; a failed read throws, so the caller refuses (fail closed). Lives here (not in the engine or
// the gates) so the CLI and the gates reuse it without a module cycle.
export function liveApprovedOnHead(prNum, slug, head, maintainers, ghExec) {
  return approvedOnHead(livePrReviews(prNum, slug, ghExec), head, maintainers);
}

// Active unresolved `CHANGES_REQUESTED` reviews per reviewer in submission order. A later `APPROVED` review from the
// same reviewer clears earlier change requests; `DISMISSED`, `COMMENTED`, and `PENDING` reviews are inactive.
export function activeChangeRequests(reviews) {
  const byReviewer = new Map();
  const anonymous = [];
  for (const r of reviews || []) {
    if (!r || typeof r !== "object") continue;
    const key = typeof r.login === "string" && r.login ? r.login.toLowerCase() : null;
    if (r.state === "CHANGES_REQUESTED") {
      if (!key) {
        anonymous.push(r);
      } else {
        const list = byReviewer.get(key) ?? [];
        list.push(r);
        byReviewer.set(key, list);
      }
    } else if (r.state === "APPROVED" && key) {
      byReviewer.set(key, []);
    }
  }
  const active = new Set([...anonymous, ...[...byReviewer.values()].flat()]);
  return (reviews || []).filter((r) => active.has(r));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normSpace = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

function maintainerCommentsSection(verifierText) {
  const raw = String(verifierText || "").replace(/\r\n?/g, "\n");
  const details = /```apm-report[ \t]*\n/.test(raw) ? reportDetails(raw) : raw;
  const heading = /^#{2,4}\s+Maintainer comments\s*$/im.exec(details);
  if (!heading) return "";
  const after = details.slice(heading.index + heading[0].length);
  const nextHeading = /\n#{1,6}\s+/.exec(after);
  return (nextHeading ? after.slice(0, nextHeading.index) : after).trim();
}

function splitSectionEntries(section) {
  const entries = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) entries.push(trimmed);
    current = "";
  };
  for (const line of section.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (trimmed.startsWith("|")) {
      flush();
      if (!/^\|[\s:|-]+\|?$/.test(trimmed)) entries.push(trimmed);
      continue;
    }
    if (/^(?:[-*+]|\d+\.)\s+/.test(line)) {
      flush();
      current = line;
    } else if (current) {
      current += `\n${line}`;
    } else {
      current = line;
    }
  }
  flush();
  return entries;
}

const MIN_UNQUOTED_BODY_LEN = 20;

function entryMatchesReview(entry, review, { allowCommitMatch = true } = {}) {
  if (review.id) {
    const idRe = new RegExp(`(?:^|[^0-9A-Za-z_])${escapeRe(String(review.id))}(?:$|[^0-9A-Za-z_])`);
    if (idRe.test(entry)) return true;
  }
  if (allowCommitMatch && typeof review.commit === "string" && HEX_SHA.test(review.commit)) {
    const lowerCommit = review.commit.toLowerCase();
    for (const m of entry.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
      if (lowerCommit.startsWith(m[0].toLowerCase())) return true;
    }
  }
  const normBody = normSpace(review.body);
  if (normBody.length >= 3) {
    if (normBody.length >= MIN_UNQUOTED_BODY_LEN && normSpace(entry).includes(normBody)) return true;
    for (const m of entry.matchAll(/"([^"]+)"|“([^”]+)”/g)) {
      const q = normSpace(m[1] ?? m[2] ?? "");
      if (q && (q === normBody || (q.length >= 8 && normBody.includes(q)))) return true;
    }
  }
  return false;
}

// True when `review` was submitted at or before `verifiedAt` and an entry in the verifier's `### Maintainer comments`
// section identifies `review` (by id, unique 7+ char commit SHA prefix, or quoted body) and marks it `respected`,
// with no matching entry negated.
export function reviewRespectedByVerifier(review, verifierText, verifiedAt, { allowCommitMatch = true } = {}) {
  if (!review || typeof review !== "object") return false;
  const submittedMs = Date.parse(review.submittedAt ?? "");
  const verifiedMs = Date.parse(verifiedAt ?? "");
  if (!Number.isFinite(submittedMs) || !Number.isFinite(verifiedMs) || submittedMs > verifiedMs) return false;
  const section = maintainerCommentsSection(verifierText);
  if (!section) return false;
  let matchedPositive = false;
  for (const entry of splitSectionEntries(section)) {
    if (!entryMatchesReview(entry, review, { allowCommitMatch })) continue;
    if (NEGATED_RESPECTED.test(entry)) return false;
    if (/\brespected\b/i.test(entry)) matchedPositive = true;
  }
  return matchedPositive;
}

function parseTimelineOutput(prNum, raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`PR #${prNum} timeline could not be parsed: ${firstLine(e)}`, { cause: e });
    }
    if (!Array.isArray(parsed)) throw new Error(`PR #${prNum} timeline could not be parsed: expected array`);
    return parsed.length > 0 && Array.isArray(parsed[0]) ? parsed.flat() : parsed;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (e) {
      throw new Error(`PR #${prNum} timeline could not be parsed: ${firstLine(e)}`, { cause: e });
    }
  }
  return rows;
}

// Returns the latest ISO timestamp of a live `ready_for_review` timeline event by a non-bot configured maintainer, or
// `null` when none exists. Throws on read or parse failure so the caller fails closed.
export function liveDesignAcceptedAt(prNum, slug, maintainers, ghExec) {
  let out;
  try {
    out = ghExec([
      "api",
      `repos/${slug}/issues/${prNum}/timeline`,
      "--paginate",
      "--jq",
      ".[] | select(.event == \"ready_for_review\") | {event: .event, actor: .actor.login, bot: (.actor.type == \"Bot\"), createdAt: .created_at} | @json",
    ]);
  } catch (e) {
    throw new Error(`PR #${prNum} timeline could not be read: ${firstLine(e)}`, { cause: e });
  }
  const events = parseTimelineOutput(prNum, out);
  let latestMs = -Infinity;
  let latestIso = null;
  for (const ev of events) {
    if (!ev || typeof ev !== "object" || ev.event !== "ready_for_review") continue;
    const actor = pickStr(ev.actor, ev.actor?.login, "");
    const isBot = ev.bot === true || ev.actor?.type === "Bot" || actor.endsWith("[bot]");
    if (isBot || !isMaintainer(actor, maintainers)) continue;
    const createdAt = pickStr(ev.createdAt, ev.created_at, null);
    const ms = Date.parse(createdAt ?? "");
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = createdAt;
    }
  }
  return latestIso;
}
