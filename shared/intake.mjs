// Shared intake validation and discrepancy rules for the board (shared/request.ts, server/intake.ts)
// and the CLI (workflow/lib/request.mjs). Dependency-free ESM so both Node CLI and the board bundle load it cleanly.
import { sameName } from "./helpers.mjs";

// Where new issues may start (workflow/spec/states.md section 1), and the language tag rule the CLI uses.
export const INTAKE_STATES = ["Triage", "Backlog"];
export const DUPLICATE_TITLE_MODES = ["warn", "error", "off"];
export const LANGUAGE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;
// Label groups (workflow/spec/labels.md) and the ones the drafting agent may suggest from.
export const LABEL_GROUPS = ["state", "priority", "size", "mode", "source", "verdict", "area", "custom"];
export const SUGGESTED_GROUPS = ["priority", "area"];
// Label groups that hold at most one label on an issue (workflow/spec/labels.md). The group comes from the
// catalog entry, never from the label name, so a repository can rename its priority labels.
export const SINGLE_VALUE_GROUPS = ["priority"];

// The request's hidden marker. Any copy in the agent's title or body is removed first, and the lookup reads only
// the body's last line, so a pasted or echoed marker cannot pass for another request (6.4 step 5).
const MARKER_ANY = /<!--\s*apm:request\b[\s\S]*?-->/g;
export const REQUEST_ID = /^[A-Za-z0-9-]+$/;
export const requestMarker = (id) => `<!-- apm:request ${id} -->`;
export const stripMarkers = (s) => s.replace(MARKER_ANY, "");
// The body with any existing marker removed and the marker for `id` on its last line.
export function appendRequestMarker(body, id) {
  if (!REQUEST_ID.test(id ?? "")) throw new Error(`invalid request id "${id}" (letters, digits and hyphens only)`);
  const text = stripMarkers(body ?? "").trimEnd();
  return `${text}${text ? "\n\n" : ""}${requestMarker(id)}`;
}
export function markerOf(body) {
  const last = (body ?? "").trimEnd().split("\n").at(-1)?.trim() ?? "";
  return /^<!-- apm:request ([A-Za-z0-9-]+) -->$/.exec(last)?.[1] ?? null;
}

// Normalize an issue title for duplicate comparison: strip markers, trim, remove leading recognized bracket
// agent prefixes (such as [agy], [codex], or [agy:gemini], with or without trailing space), collapse repeated
// whitespace, and lowercase. Other bracketed text such as [iOS] or [Android] stays intact.
const AGENT_PREFIX_NAMES = ["claude", "codex", "agy", "codebuddy", "opencode", "muse", "gemini", "apm", "agent"];
export const LEADING_AGENT_PREFIX = new RegExp(`^(?:\\[(?:${AGENT_PREFIX_NAMES.join("|")})(?::[\\w.-]+)?\\]\\s*)+`, "i");
export function normalizeTitle(title) {
  if (typeof title !== "string") return "";
  const cleaned = stripMarkers(title).trim().replace(LEADING_AGENT_PREFIX, "");
  return cleaned.trim().replace(/\s+/g, " ").toLowerCase();
}

// Return open non-PR issues whose normalized title equals the target title. Ignores empty normalized titles.
export function findDuplicateOpenIssues(title, openIssues) {
  const target = normalizeTitle(title);
  if (!target || !Array.isArray(openIssues)) return [];
  return openIssues.filter((issue) => {
    if (!issue || issue.pull_request) return false;
    const state = typeof issue.state === "string" ? issue.state.toLowerCase() : "";
    const ghState = typeof issue.githubState === "string" ? issue.githubState.toLowerCase() : "";
    if (state === "closed" || ghState === "closed") return false;
    return normalizeTitle(issue.title) === target;
  });
}

// Check labels against the current catalog. Keep only labels in the suggested groups. Report the rest as
// stale. Report two or more kept labels in a single-value group as a conflict. Names match without case,
// as in parseAnswer, and kept labels use the catalog spelling.
export function checkLabels(labels, catalog) {
  const allowed = catalog.filter((l) => SUGGESTED_GROUPS.includes(l.group));
  const kept = [];
  const stale = [];
  const byGroup = new Map();
  for (const label of labels) {
    const entry = allowed.find((l) => sameName(l.name, label));
    if (!entry) {
      if (!stale.some((s) => sameName(s, label))) stale.push(label);
      continue;
    }
    if (kept.some((k) => sameName(k, entry.name))) continue;
    kept.push(entry.name);
    if (SINGLE_VALUE_GROUPS.includes(entry.group)) {
      byGroup.set(entry.group, [...(byGroup.get(entry.group) ?? []), entry.name]);
    }
  }
  const conflicts = [...byGroup.entries()].filter(([, xs]) => xs.length > 1).map(([group, xs]) => ({ group, labels: xs }));
  return { labels: kept, stale, conflicts };
}

export const labelConflictText = (conflicts) =>
  conflicts.map((c) => `${c.labels.join(" and ")} are both ${c.group} labels`).join("; ");

// The refusal for a conflicting answer, or null when the labels have no conflict.
export function labelConflictProblem(labels, catalog) {
  const { conflicts } = checkLabels(labels, catalog);
  return conflicts.length ? `Conflicting labels: ${labelConflictText(conflicts)}. Keep only one label from that group.` : null;
}

// The recheck at confirm: the revised labels and the note for the preview, or null when nothing changed.
export function labelRecheck(labels, catalog) {
  const checked = checkLabels(labels, catalog);
  if (!checked.stale.length && !checked.conflicts.length) return null;
  const parts = [];
  if (checked.stale.length) parts.push(`${checked.stale.join(", ")} ${checked.stale.length === 1 ? "is" : "are"} no longer in the label catalog and ${checked.stale.length === 1 ? "was" : "were"} removed from the draft`);
  if (checked.conflicts.length) parts.push(`conflicting labels: ${labelConflictText(checked.conflicts)}`);
  const next = checked.conflicts.length && !checked.stale.length ? "Revise the draft to keep only one label from that group." : "Check the draft and confirm again.";
  return { labels: checked.labels, text: `Labels changed: ${parts.join("; ")}. ${next}` };
}

// The full recheck at confirm: compares previewed (type, state) against recomputed values and checks labels against
// the current catalog. Updates all changed fields in one pass so a second confirm files cleanly.
export function draftRecheck(prev, next, labels, catalog) {
  const labelResult = labelRecheck(labels, catalog);
  const typeChanged = prev.type !== undefined && prev.type !== next.type;
  const stateChanged = prev.state !== undefined && prev.state !== next.state;
  if (!labelResult && !typeChanged && !stateChanged) return null;
  if (labelResult && !typeChanged && !stateChanged) {
    return { type: next.type, state: next.state, labels: labelResult.labels, text: labelResult.text };
  }
  const parts = [];
  if (typeChanged) parts.push(`type changed from ${prev.type ?? "none"} to ${next.type ?? "none"}`);
  if (stateChanged) parts.push(`start state changed from ${prev.state} to ${next.state}`);
  const metaText = `Draft updated: ${parts.join("; ")}. Check the draft and confirm again.`;
  const text = labelResult ? `${metaText} ${labelResult.text}` : metaText;
  return { type: next.type, state: next.state, labels: labelResult ? labelResult.labels : labels, text };
}

// The labels a create sends: the start state plus the suggested labels the repository has.
export const createLabels = (state, suggested) => [state, ...suggested.filter((l) => l !== state)];

// The labels a PATCH sends (GitHub replaces the whole list): the issue's current state label, its labels outside
// the allowed groups, and the answer's allowed labels. The state never changes here (6.6).
export function patchLabels(current, states, allowed, answer) {
  const lower = (xs) => new Set(xs.map((x) => x.toLowerCase()));
  const st = lower(states);
  const al = lower(allowed);
  const keep = current.filter((l) => st.has(l.toLowerCase()) || !al.has(l.toLowerCase()));
  return [...keep, ...answer.filter((l) => !keep.some((k) => sameName(k, l)))];
}

// The native type a create sends when issueTypes is not empty: the agent's if listed, else the form's, else the
// first, because a non-empty issueTypes means every issue has a type (workflow/spec/config.md). null when empty.
export function issueTypeOf(issueTypes, answer, formType) {
  if (!issueTypes.length) return null;
  const pick = (t) => (t ? issueTypes.find((x) => sameName(x, t)) : undefined);
  return pick(answer) ?? pick(formType) ?? issueTypes[0];
}

// Returns null when the repository has no issueTypes, no type was requested, or observed matches requested.
export function typeDiscrepancyOf(issueTypes, requested, observed) {
  if (!issueTypes.length || !requested) return null;
  if (observed && sameName(observed, requested)) return null;
  return { requested, observed: observed ?? null };
}

// Reconciles a stored discrepancy against live GitHub state: clears it when closed or when observed matches requested.
export function reconcileTypeDiscrepancy(discrepancy, observed, githubState) {
  if (!discrepancy || githubState === "closed") return null;
  if (observed && sameName(observed, discrepancy.requested)) return null;
  return { requested: discrepancy.requested, observed };
}

// The modes a draft may name: the labels of the `mode` group, without Epic (the command sets it) and Manual.
// The drafting agent never gets them: SUGGESTED_GROUPS stays priority and area.
const NOT_REQUESTABLE_MODES = ["Epic", "Manual"];
const modeNamesOf = (catalog) => catalog.filter((l) => l.group === "mode" && !NOT_REQUESTABLE_MODES.some((n) => sameName(n, l.name))).map((l) => l.name);
// { mode, error } for a raw `mode` value: mode is the catalog spelling, or null when none was asked for.
function resolveMode(raw, catalog) {
  if (raw == null || String(raw).trim() === "") return { mode: null, error: null };
  const names = modeNamesOf(catalog);
  const want = String(raw).trim();
  const mode = names.find((m) => sameName(m, want)) ?? null;
  return mode ? { mode, error: null } : { mode: null, error: `unknown mode "${want}" (allowed: ${names.join(", ") || "none"})` };
}

// Validate an intake draft against the repository config (labels, issueTypes, intake).
// Rejects multiple labels in any single-value group (priority, by catalog group), unknown or missing native type
// when issueTypes is non-empty, states outside INTAKE_STATES or unconfigured in the catalog, and unconfigured or
// non-suggested labels. Never invents size, owner/assignee, or dependencies.
export function validateIntakeDraft(draft, config) {
  const errors = [];
  const catalog = Array.isArray(config?.labels) ? config.labels : [];
  const issueTypes = Array.isArray(config?.issueTypes) ? config.issueTypes : [];
  const rawTitle = typeof draft?.title === "string" ? stripMarkers(draft.title).trim() : "";
  if (!rawTitle) errors.push("title is required");
  else if (rawTitle.length > 256) errors.push("title must be at most 256 characters");

  const rawBody = typeof draft?.body === "string" ? stripMarkers(draft.body).trim() : "";

  // State: defaults to config.intake.state (or "Triage"), must be in INTAKE_STATES and configured as a state label.
  const rawState = draft?.state != null && String(draft.state).trim() !== ""
    ? String(draft.state).trim()
    : (config?.intake?.state || "Triage");
  const matchedIntakeState = INTAKE_STATES.find((s) => sameName(s, rawState)) ?? null;
  const stateCatalog = catalog.filter((l) => l.group === "state");
  let normalizedState = matchedIntakeState ?? rawState;
  if (!matchedIntakeState) {
    errors.push(`state "${rawState}" is not an intake state (allowed: ${INTAKE_STATES.join(", ")})`);
  } else if (stateCatalog.length > 0) {
    const catalogEntry = stateCatalog.find((l) => sameName(l.name, matchedIntakeState));
    if (!catalogEntry) {
      errors.push(`state "${matchedIntakeState}" is not configured as a state label in the catalog`);
    } else {
      normalizedState = catalogEntry.name;
    }
  }

  // Native type: required and must match issueTypes when issueTypes is non-empty; disallowed when issueTypes is empty.
  const rawType = draft?.type != null && String(draft.type).trim() !== "" ? String(draft.type).trim() : null;
  let normalizedType = null;
  if (issueTypes.length > 0) {
    if (!rawType) {
      errors.push(`native type is required (allowed: ${issueTypes.join(", ")})`);
    } else {
      const matched = issueTypes.find((t) => sameName(t, rawType));
      if (!matched) errors.push(`unknown native type "${rawType}" (allowed: ${issueTypes.join(", ")})`);
      else normalizedType = matched;
    }
  } else if (rawType) {
    errors.push(`native type "${rawType}" is not allowed when issueTypes is empty`);
  }

  // Labels: must be in SUGGESTED_GROUPS (priority, area) and have at most one label per SINGLE_VALUE_GROUPS.
  const rawLabels = Array.isArray(draft?.labels) ? draft.labels.filter((l) => typeof l === "string" && l.trim() !== "").map((l) => l.trim()) : [];
  const checked = checkLabels(rawLabels, catalog);
  for (const s of checked.stale) {
    errors.push(`label "${s}" is not an allowed intake label`);
  }
  if (checked.conflicts.length > 0) {
    errors.push(`conflicting labels: ${labelConflictText(checked.conflicts)}`);
  }

  // Mode: optional, only when the maintainer asks (the labels list still refuses it).
  const modeResult = resolveMode(draft?.mode, catalog);
  if (modeResult.error) errors.push(modeResult.error);

  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      title: rawTitle,
      body: rawBody,
      type: normalizedType,
      state: normalizedState,
      labels: checked.labels,
      mode: modeResult.mode,
      createLabels: createLabels(normalizedState, modeResult.mode ? [...checked.labels, modeResult.mode] : checked.labels),
    },
  };
}

// An epic draft is an intake draft plus `items: [{ key, title, body, type?, size?, mode?, dependsOn? }]`. The epic gets the
// Epic label (the same name as EPIC_LABEL in workflow/lib/protocol.mjs); each item is filed under it and inherits its
// priority and area. Items do not nest: an item may not be an epic. `dependsOn` lists the keys of earlier items and
// issue numbers. The default size list is the one in workflow/lib/plan.mjs.
export const EPIC_ITEM_LABEL = "Epic";
const ITEM_KEY = /^[A-Za-z0-9-]+$/;
export function validateEpicDraft(draft, config) {
  // The epic itself takes no mode: it gets Epic, which excludes Explore and Design (workflow/spec/labels.md).
  const hasEpicMode = draft?.mode != null && String(draft.mode).trim() !== "";
  const head = validateIntakeDraft(hasEpicMode ? { ...draft, mode: undefined } : draft, config);
  const errors = [...head.errors];
  if (hasEpicMode) errors.push("the epic takes no mode (it gets the Epic label): set `mode` on an item");
  const catalog = Array.isArray(config?.labels) ? config.labels : [];
  const issueTypes = Array.isArray(config?.issueTypes) ? config.issueTypes : [];
  const sizes = catalog.filter((l) => l.group === "size").map((l) => l.name);
  const sizeNames = sizes.length ? sizes : ["Size:S", "Size:M", "Size:L"];
  if (!catalog.some((l) => sameName(l.name, EPIC_ITEM_LABEL))) errors.push(`the ${EPIC_ITEM_LABEL} label is not in the label catalog`);
  if (draft?.epic === true || (Array.isArray(draft?.labels) && draft.labels.some((l) => sameName(String(l), EPIC_ITEM_LABEL)))) {
    errors.push(`the ${EPIC_ITEM_LABEL} label is set by the command: remove it from the draft`);
  }
  const raw = draft?.items;
  const items = [];
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push("items must be a non-empty list");
  } else {
    const seen = [];
    raw.forEach((it, i) => {
      const at = `item ${i + 1}`;
      if (!it || typeof it !== "object" || Array.isArray(it)) return void errors.push(`${at}: must be an object`);
      const key = typeof it.key === "string" ? it.key : "";
      if (!ITEM_KEY.test(key)) errors.push(`${at}: key must use letters, digits and hyphens only`);
      else if (seen.includes(key)) errors.push(`${at}: duplicate key "${key}"`);
      const name = key ? `${at} (${key})` : at;
      if (it.epic === true || it.items !== undefined || (Array.isArray(it.labels) && it.labels.some((l) => sameName(String(l), EPIC_ITEM_LABEL)))) {
        errors.push(`${name}: an item cannot be an epic; epics do not nest`);
      } else if (it.labels !== undefined) {
        errors.push(`${name}: items take no labels; they inherit the priority and area of the epic`);
      }
      const title = typeof it.title === "string" ? stripMarkers(it.title).trim() : "";
      if (!title) errors.push(`${name}: title is required`);
      else if (title.length > 256) errors.push(`${name}: title must be at most 256 characters`);
      const body = typeof it.body === "string" ? stripMarkers(it.body).trim() : "";
      let type = head.normalized.type;
      if (it.type != null && String(it.type).trim() !== "") {
        const matched = issueTypes.find((t) => sameName(t, String(it.type).trim()));
        if (!issueTypes.length) errors.push(`${name}: native type "${it.type}" is not allowed when issueTypes is empty`);
        else if (!matched) errors.push(`${name}: unknown native type "${it.type}" (allowed: ${issueTypes.join(", ")})`);
        else type = matched;
      }
      let size = null;
      if (it.size != null && String(it.size).trim() !== "") {
        const want = String(it.size).trim().toLowerCase();
        size = sizeNames.find((s) => s.toLowerCase() === want || s.split(":").pop().toLowerCase() === want) ?? null;
        if (!size) errors.push(`${name}: unknown size "${it.size}" (allowed: ${sizeNames.join(", ")})`);
      }
      const modeResult = resolveMode(it.mode, catalog);
      if (modeResult.error) errors.push(`${name}: ${modeResult.error}`);
      const dependsOn = [];
      for (const d of it.dependsOn === undefined ? [] : Array.isArray(it.dependsOn) ? it.dependsOn : [null]) {
        if (typeof d === "number" && Number.isInteger(d) && d > 0) dependsOn.push(d);
        else if (typeof d === "string" && seen.includes(d)) dependsOn.push(d);
        else errors.push(`${name}: dependsOn "${d}" is not the key of an earlier item or an issue number`);
      }
      if (key) seen.push(key);
      items.push({ key, title, body, type, size, mode: modeResult.mode, dependsOn });
    });
  }
  return { ok: errors.length === 0, errors, normalized: { ...head.normalized, items } };
}

// Compare requested intake metadata against observed GitHub issue metadata.
// Strictly preserves observed values (null / empty when absent on GitHub; never substitutes requested values).
export function verifyIntakeIssue(requested, observed, config) {
  const catalog = Array.isArray(config?.labels) ? config.labels : [];
  const issueTypes = Array.isArray(config?.issueTypes) ? config.issueTypes : [];
  const obsLabels = Array.isArray(observed?.labels) ? observed.labels : [];

  const stateNames = catalog.filter((l) => l.group === "state").map((l) => l.name);
  const priorityNames = catalog.filter((l) => l.group === "priority").map((l) => l.name);

  const observedType = observed?.type ? String(observed.type) : null;
  const observedState = observed?.state !== undefined
    ? (observed.state ? String(observed.state) : null)
    : (obsLabels.find((l) => stateNames.some((s) => sameName(s, l))) ?? null);
  const observedPriorities = obsLabels.length > 0
    ? obsLabels.filter((l) => priorityNames.some((p) => sameName(p, l)))
    : (observed?.priority ? [String(observed.priority)] : []);
  const observedPriority = observedPriorities[0] ?? null;
  const observedParent = typeof observed?.parent === "number" ? observed.parent : null;
  const observedMilestone = observed?.milestone != null && observed.milestone !== "" ? observed.milestone : null;
  const observedProjects = Array.isArray(observed?.projects) ? observed.projects.map(String) : [];
  const observedDependencies = Array.isArray(observed?.dependencies) ? observed.dependencies.map(Number).filter(Number.isInteger) : [];

  const differences = [];

  // Native type
  const reqType = requested?.type ? String(requested.type) : null;
  if (reqType && issueTypes.length > 0) {
    const disc = typeDiscrepancyOf(issueTypes, reqType, observedType);
    if (disc) {
      differences.push({
        field: "type",
        requested: disc.requested,
        observed: disc.observed,
        message: `type: requested "${disc.requested}", observed ${disc.observed ? `"${disc.observed}"` : "none"}`,
      });
    }
  } else if (reqType && issueTypes.length === 0) {
    if (!observedType || !sameName(observedType, reqType)) {
      differences.push({
        field: "type",
        requested: reqType,
        observed: observedType,
        message: `type: requested "${reqType}", observed ${observedType ? `"${observedType}"` : "none"}`,
      });
    }
  }

  // State
  const reqState = requested?.state ? String(requested.state) : null;
  if (reqState) {
    if (!observedState || !sameName(observedState, reqState)) {
      differences.push({
        field: "state",
        requested: reqState,
        observed: observedState,
        message: `state: requested "${reqState}", observed ${observedState ? `"${observedState}"` : "none"}`,
      });
    }
  }

  // Priority (resolved by catalog group so custom priority names work)
  const reqLabels = Array.isArray(requested?.labels) ? requested.labels : [];
  const reqPriority = requested?.priority
    ? String(requested.priority)
    : (reqLabels.find((l) => priorityNames.some((p) => sameName(p, l))) ?? null);
  if (observedPriorities.length > 1) {
    differences.push({
      field: "priority",
      requested: reqPriority,
      observed: observedPriorities,
      message: `priority: observed multiple priority labels (${observedPriorities.join(", ")})`,
    });
  } else if (reqPriority) {
    if (!observedPriority || !sameName(observedPriority, reqPriority)) {
      differences.push({
        field: "priority",
        requested: reqPriority,
        observed: observedPriority,
        message: `priority: requested "${reqPriority}", observed ${observedPriority ? `"${observedPriority}"` : "none"}`,
      });
    }
  }

  // Requested links: parent, milestone, projects, dependencies
  if (requested?.parent != null) {
    const reqParent = Number(requested.parent);
    if (observedParent !== reqParent) {
      differences.push({
        field: "parent",
        requested: reqParent,
        observed: observedParent,
        message: `parent: requested #${reqParent}, observed ${observedParent != null ? `#${observedParent}` : "none"}`,
      });
    }
  }

  if (requested?.milestone != null && requested.milestone !== "") {
    const reqMs = requested.milestone;
    if (observedMilestone == null || !sameName(String(observedMilestone), String(reqMs))) {
      differences.push({
        field: "milestone",
        requested: reqMs,
        observed: observedMilestone,
        message: `milestone: requested "${reqMs}", observed ${observedMilestone != null ? `"${observedMilestone}"` : "none"}`,
      });
    }
  }

  if (Array.isArray(requested?.projects) && requested.projects.length > 0) {
    const missing = requested.projects.filter((p) => !observedProjects.some((o) => sameName(o, String(p))));
    if (missing.length > 0) {
      differences.push({
        field: "projects",
        requested: requested.projects,
        observed: observedProjects,
        message: `projects: missing ${missing.map((p) => `"${p}"`).join(", ")} (observed: ${observedProjects.length ? observedProjects.join(", ") : "none"})`,
      });
    }
  }

  if (Array.isArray(requested?.dependencies) && requested.dependencies.length > 0) {
    const reqDeps = requested.dependencies.map(Number).filter(Number.isInteger);
    const missing = reqDeps.filter((d) => !observedDependencies.includes(d));
    if (missing.length > 0) {
      differences.push({
        field: "dependencies",
        requested: reqDeps,
        observed: observedDependencies,
        message: `dependencies: missing ${missing.map((d) => `#${d}`).join(", ")} (observed: ${observedDependencies.length ? observedDependencies.map((d) => `#${d}`).join(", ") : "none"})`,
      });
    }
  }

  return {
    ok: differences.length === 0,
    observed: {
      type: observedType,
      state: observedState,
      priority: observedPriority,
      priorities: observedPriorities,
      parent: observedParent,
      milestone: observedMilestone,
      projects: observedProjects,
      dependencies: observedDependencies,
    },
    differences,
  };
}
