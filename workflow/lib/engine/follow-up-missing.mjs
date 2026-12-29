// The missing-permission card of a follow-up run (spec: workflow/spec/engine.md, "Follow-ups"; workflow/spec/permissions.md,
// "Follow-up proposals"). After a report is stored, each `missing` item of the report and each broker denial of the run
// is one item. A read-only item gets a proposed `allow` entry for the role `follow-up`; the maintainer answers on one card.
// The text of a `missing` item comes from an agent, so it never becomes a pattern by itself: only `proposalShape` output
// does, and only when every capability of the command is a read.
import { classify } from "../broker-classify.mjs";
import { grantPatternForShape, sanitizeDenialText } from "../denial-shape.mjs";
import { permissionMatch } from "../explain.mjs";
import { proposalShape, proposalUnit } from "../proposal-shape.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { invariant, namesGuardedPath } from "../rules.mjs";
import { renderMessage } from "../../../shared/i18n/render.mjs";
import { dismissDecisions, openDecisions, requestDecision } from "./decisions.mjs";
import { getFollowUp, ignoreMissing } from "./follow-ups.mjs";
import { coverage } from "./rule-gaps.mjs";
import { readRun } from "./runs.mjs";
import { engineState } from "./state/index.mjs";

export const FOLLOW_UP_ROLE = "follow-up";
const MISSING_KIND = "follow-up-missing";
const READ_ONLY = new Set(["read", "gh-read"]);
const WRITE_TOOL_SHAPE = "Edit";
const PERMISSION_SOURCES = new Set(["broker", "sandbox"]);
const missingTarget = (id) => `${MISSING_KIND}:${id}`;

// The programs that only read, with any argument. An allow entry skips the broker's path and option checks (they are Tier 3),
// and its pattern covers every argument form. So a program with a write or run option is not here: `sort -o`, `uniq` with a
// second operand, `rg --pre`, `git grep -O`, `git branch -D`, `git tag`, `git remote set-url`, `git log --output`.
const READ_PROGRAMS = new Set(["head", "tail", "wc", "cat", "ls", "stat", "cut", "tr", "basename", "dirname", "pwd", "which"]);

// { shape, pattern } when `shape` may be offered as a read-only allow entry for the role `follow-up`, else null.
// Refused: a shape that cannot be granted, a Tier 0 unit, a program that is not in READ_PROGRAMS, and any command with a
// capability outside read and gh-read.
export function readOnlyProposal(shape) {
  if (typeof shape !== "string") return null;
  const proposal = proposalShape(shape, FOLLOW_UP_ROLE);
  return proposal && !proposalRefusal(proposal) ? proposal : null;
}

function proposalRefusal(proposal) {
  const { shape } = proposal;
  if (shape.startsWith("mcp ") || shape.startsWith("fetch ")) return "network";
  const found = classify({ kind: "command", command: shape }, {});
  const caps = found?.parts ? found.parts.map((p) => p.cap) : [found?.cap];
  if (found?.redirect) return "write";
  if (caps.some((cap) => ["network", "fetch", "mcp"].includes(cap))) return "network";
  if (!caps.length || !caps.every((cap) => READ_ONLY.has(cap))) return "write";
  if (!READ_PROGRAMS.has(shape.split(" ")[0])) return "program";
  return grantPatternForShape(shape) ? null : "unmatched";
}

function whyNotGrantable(raw, refusal, { covered, sandbox }) {
  if (namesGuardedPath(raw.text) || namesGuardedPath(raw.reason)) return "tier0";
  if (raw.source === "broker" && /^invariant:/.test(raw.reason ?? "")) return "tier0";
  // proposalShape drops forbidden commands before classification. Check the original unit.
  const rule = invariant(proposalUnit(raw.text), FOLLOW_UP_ROLE);
  if (rule && rule !== "credentials") return "tier0";
  if (covered && sandbox) return "sandbox";
  return refusal;
}

export function missingExplanation(item, language) {
  return renderMessage(language, item.whyMsg, item.why ?? item.sandboxNote ?? "");
}

function explanation(raw, code, id) {
  if (!code) return {};
  const whyMsg = { key: "kit.followUpMissing.why." + code, vars: { id: id ?? "<id>" } };
  return {
    whyMsg, why: renderMessage("en", whyMsg, ""),
    ...(code === "sandbox" ? { sandboxNote: `the sandbox of ${clean(raw.provider)} refuses this command; an entry cannot change that` } : {}),
  };
}

// The whole text goes through the privacy check first. A cut before it could split a private value so that no part matches.
const clean = (text) => sanitizeDenialText(String(text ?? "").trim(), "(redacted)").slice(0, 100);

const cleanReason = (reason) => (typeof reason === "string" && reason.trim() ? clean(reason) : null);

// The raw items of one report: { shape, what, provider, source } for each `missing` entry and each denial.
function rawItems(missing, denials) {
  return [
    ...(Array.isArray(missing) ? missing : []).map((m) => ({ text: m?.what, reason: m?.reason, provider: m?.provider ?? null, source: m?.source ?? "other" })),
    // A follow-up run is read-only, so a refused write tool (shape `Edit`, see normalizeDenialShape) is expected, not missing.
    ...(Array.isArray(denials) ? denials : []).filter((d) => d?.shape !== WRITE_TOOL_SHAPE).map((d) => ({ text: d?.shape, reason: d?.rule, provider: null, source: "broker" })),
  ].filter((m) => typeof m.text === "string" && m.text.trim());
}

const baseProvider = (target) => parseTarget(target).provider;

// The unresolved items of a report. An item is dropped when its key is in the record's `ignoredMissing`, or when an active
// entry covers it. One exception: a covered item that the same provider reports again with `source: "sandbox"` stays, as
// "not grantable", with a note: an entry cannot lift a refusal of the provider's sandbox. It is not offered by earlier cards here.
export function collectMissingItems(engine, followUp, { missing, denials }, now = engine.now?.() ?? Date.now()) {
  const { coveredUnscoped } = coverage(engine, now);
  const ignored = new Set(followUp?.ignoredMissing ?? []);
  const targets = roleProviders(engine.config ?? {}, FOLLOW_UP_ROLE);
  const items = new Map();
  for (const raw of rawItems(missing, denials)) {
    const item = buildItem(engine, raw, { coveredUnscoped, targets, now, id: followUp?.id });
    if (item && !ignored.has(item.key) && !items.has(item.key)) items.set(item.key, item);
  }
  return [...items.values()];
}

const matchCount = (engine, pattern, now) => {
  try {
    return permissionMatch(engine.dir, { role: FOLLOW_UP_ROLE, pattern }, now).count;
  } catch {
    return 0;
  }
};

// One item, or null when an active entry covers it (and no sandbox note applies).
function buildItem(engine, raw, { coveredUnscoped, targets, now, id }) {
  const candidate = proposalShape(raw.text, FOLLOW_UP_ROLE);
  const refusal = candidate ? proposalRefusal(candidate) : "unmatched";
  const proposal = refusal ? null : candidate;
  const shape = candidate?.shape ?? null;
  const covered = Boolean(shape) && coveredUnscoped(FOLLOW_UP_ROLE, shape);
  const sandbox = covered && raw.source === "sandbox" && Boolean(raw.provider)
    && targets.some((t) => t === raw.provider || baseProvider(t) === raw.provider);
  if (covered && !sandbox) return null;
  // An item with no read-only proposal shows its own (sanitized) text, never a cut-down shape that reads like a command.
  const shown = clean(proposal ? proposal.shape : raw.text);
  const pattern = covered ? null : proposal?.pattern ?? null;
  const code = pattern ? null : whyNotGrantable(raw, refusal, { covered, sandbox });
  return {
    key: pattern ?? shown, shape: shown, pattern, grantable: pattern !== null,
    count7d: pattern ? matchCount(engine, pattern, now) : 0, provider: raw.provider ? clean(raw.provider) : null, source: clean(raw.source),
    reason: cleanReason(raw.reason),
    ...explanation(raw, code, id),
  };
}

const openCardOf = (engine, id) => openDecisions(engineState(engine)).find((d) => d.kind === MISSING_KIND && d.target === missingTarget(id)) ?? null;

// The items of a card that are still unresolved: not in `ignoredMissing` and, when grantable, not allowed by an entry since.
export function stillUnresolved(engine, followUp, items, now = engine.now?.() ?? Date.now()) {
  const { coveredUnscoped } = coverage(engine, now);
  const ignored = new Set(followUp?.ignoredMissing ?? []);
  return (Array.isArray(items) ? items : []).filter((i) => !ignored.has(i.key) && !(i.grantable && coveredUnscoped(FOLLOW_UP_ROLE, i.shape)));
}

// The items of this report that the open card does not hold yet. While a card is open, the same items open no new card.
// After any answer but `ignore` (which `ignoredMissing` keeps), a report that has the item again offers it again.
function followUpMissingItems(engine, followUp, { missing, denials }, now) {
  const offered = new Set((openCardOf(engine, followUp.id)?.context?.items ?? []).map((i) => i.key));
  return collectMissingItems(engine, followUp, { missing, denials }, now).filter((i) => !offered.has(i.key));
}

// The denials of the run that the last report names, for the CLI (the run record keeps them next to `missing`).
function reportedRunOf(engine, followUp) {
  const run = followUp.reports.at(-1)?.run;
  return run ? readRun(engineState(engine), run) : null;
}

// The record with `allowed: true` on each `missing` item of its last report that an entry now allows (`follow-up show`).
export function markAllowed(engine, followUp, now = engine.now?.() ?? Date.now()) {
  const last = followUp.reports?.at(-1);
  if (!Array.isArray(last?.missing) || !last.missing.length) return followUp;
  const { coveredUnscoped } = coverage(engine, now);
  const missing = last.missing.map((m) => {
    const shape = typeof m?.what === "string" ? proposalShape(m.what, FOLLOW_UP_ROLE)?.shape : null;
    return shape && coveredUnscoped(FOLLOW_UP_ROLE, shape) ? { ...m, allowed: true } : m;
  });
  return { ...followUp, reports: [...followUp.reports.slice(0, -1), { ...last, missing }] };
}

// The unresolved items of a follow-up (the CLI and `--allow` use it): the items of the last report and of its run, and the
// items that the open card still holds from earlier reports.
export function currentMissingItems(engine, id, now = engine.now?.() ?? Date.now()) {
  const followUp = getFollowUp(engine.state, id);
  if (!followUp) throw Object.assign(new Error(`no follow-up ${id}`), { code: "NO_FOLLOW_UP" });
  const last = followUp.reports.at(-1);
  const fresh = collectMissingItems(engine, followUp, { missing: last?.missing ?? [], denials: reportedRunOf(engine, followUp)?.denials ?? [] }, now);
  const held = stillUnresolved(engine, followUp, openCardOf(engine, id)?.context?.items, now).filter((i) => !fresh.some((f) => f.key === i.key));
  return [...fresh, ...held];
}

// `follow-up missing <id> --allow <key>... --ignore <key>...`. Each key must name a current item; `--allow` needs a grantable
// one and runs the read-only filter again. Nothing is written when a key is refused. With no open item left, the open card closes.
export function answerMissingItems(engine, id, { allow = [], ignore = [], by }, now = engine.now?.() ?? Date.now()) {
  const items = currentMissingItems(engine, id, now);
  const find = (key) => {
    const item = items.find((i) => i.key === key);
    if (!item) throw new Error(`no missing item ${JSON.stringify(key)} on ${id}`);
    return item;
  };
  const toAllow = allow.map((key) => {
    const item = find(key);
    const proposal = item.grantable ? readOnlyProposal(item.shape) : null;
    if (!proposal || proposal.pattern !== item.pattern) throw new Error(`${key} is not grantable: only a read-only command can be allowed`);
    return proposal.pattern;
  });
  for (const key of ignore) find(key);
  for (const match of toAllow) engine.store.addPermissionEntry({ role: FOLLOW_UP_ROLE, match, decision: "allow", scope: "local", by, reason: `follow-up missing ${id}` });
  if (ignore.length) ignoreMissing(engine.state, id, ignore);
  const left = currentMissingItems(engine, id, now);
  if (!left.length) dismissDecisions(engineState(engine), (d) => d.kind === MISSING_KIND && d.target === missingTarget(id), "items-resolved", now);
  return { allowed: toAllow, ignored: ignore, left };
}


// Opens or updates the one card of a follow-up. A card that is still open keeps its items that are still unresolved, and
// gains the new ones (`replaceOpen`). Returns the decision id, or null when no card opens.
export function openFollowUpMissingCard(engine, id, { run, missing, denials }, now = engine.now?.() ?? Date.now()) {
  const followUp = getFollowUp(engine.state, id);
  if (!followUp) return null;
  const fresh = followUpMissingItems(engine, followUp, { missing, denials }, now);
  if (!fresh.length) return null;
  const state = engineState(engine);
  const stillOpen = stillUnresolved(engine, followUp, openCardOf(engine, id)?.context?.items, now).filter((i) => !fresh.some((f) => f.key === i.key));
  const items = [...stillOpen, ...fresh];
  const grantable = items.filter((i) => i.grantable);
  const key = missingTarget(id);
  // A permission title only when every item is a refusal (`broker` or `sandbox`). An item from an older card has a source too.
  const refusals = items.every((i) => PERMISSION_SOURCES.has(i.source));
  const title = refusals ? `${followUp.id}: missing permissions` : `${followUp.id}: the run could not read some items`;
  const titleMsg = { key: refusals ? "kit.decision.followUpMissing.title.permissions" : "kit.decision.followUpMissing.title.unread", vars: { id: followUp.id } };
  const options = [
    ...(grantable.length ? [{ id: "allow", label: "Allow", labelMsg: { key: "kit.decision.followUpMissing.allow.label" }, effect: "Add one allow entry for the role follow-up for each read-only item", effectMsg: { key: "kit.decision.followUpMissing.allow.effect" } }] : []),
    { id: "edit", label: "Edit the follow-up", labelMsg: { key: "kit.decision.followUpMissing.edit.label" }, effect: `Close the card. Change the follow-up with \`apm-flow follow-up edit ${id}\``, effectMsg: { key: "kit.decision.followUpMissing.edit.effect", vars: { id } } },
    { id: "ignore", label: "Ignore", labelMsg: { key: "kit.decision.followUpMissing.ignore.label" }, effect: "Close the card. Do not ask again for these items", effectMsg: { key: "kit.decision.followUpMissing.ignore.effect" } },
  ];
  const { created, decision } = requestDecision(state, {
    kind: MISSING_KIND, key, target: key, maintainerOnly: true, replaceOpen: true, run: run ?? null,
    title, titleMsg,
    question: `Follow-up ${id} could not use ${items.length} item(s). ${grantable.length} item(s) can be allowed as read-only entries for the role follow-up.`,
    questionMsg: { key: "kit.decision.followUpMissing.question", vars: { id, count: items.length, allowable: grantable.length } },
    options,
    context: { followUp: id, items },
  }, now);
  return created ? decision.id : null;
}
