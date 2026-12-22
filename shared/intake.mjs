// Shared intake validation and discrepancy rules for the board (shared/request.ts, server/intake.ts)
// and the CLI (workflow/lib/request.mjs). Dependency-free ESM so both Node CLI and the board bundle load it cleanly.

// Where new issues may start (workflow/spec/states.md section 1), and the language tag rule the CLI uses.
export const INTAKE_STATES = ["Triage", "Backlog"];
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

// Check labels against the current catalog. Keep only labels in the suggested groups. Report the rest as
// stale. Report two or more kept labels in a single-value group as a conflict. Names match without case,
// as in parseAnswer, and kept labels use the catalog spelling.
export function checkLabels(labels, catalog) {
  const allowed = catalog.filter((l) => SUGGESTED_GROUPS.includes(l.group));
  const kept = [];
  const stale = [];
  const byGroup = new Map();
  for (const label of labels) {
    const entry = allowed.find((l) => l.name.toLowerCase() === label.toLowerCase());
    if (!entry) {
      if (!stale.some((s) => s.toLowerCase() === label.toLowerCase())) stale.push(label);
      continue;
    }
    if (kept.some((k) => k.toLowerCase() === entry.name.toLowerCase())) continue;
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
  return [...keep, ...answer.filter((l) => !keep.some((k) => k.toLowerCase() === l.toLowerCase()))];
}

// The native type a create sends when issueTypes is not empty: the agent's if listed, else the form's, else the
// first, because a non-empty issueTypes means every issue has a type (workflow/spec/config.md). null when empty.
export function issueTypeOf(issueTypes, answer, formType) {
  if (!issueTypes.length) return null;
  const pick = (t) => (t ? issueTypes.find((x) => x.toLowerCase() === t.toLowerCase()) : undefined);
  return pick(answer) ?? pick(formType) ?? issueTypes[0];
}

// Returns null when the repository has no issueTypes, no type was requested, or observed matches requested.
export function typeDiscrepancyOf(issueTypes, requested, observed) {
  if (!issueTypes.length || !requested) return null;
  if (observed && observed.toLowerCase() === requested.toLowerCase()) return null;
  return { requested, observed: observed ?? null };
}

// Reconciles a stored discrepancy against live GitHub state: clears it when closed or when observed matches requested.
export function reconcileTypeDiscrepancy(discrepancy, observed, githubState) {
  if (!discrepancy || githubState === "closed") return null;
  if (observed && observed.toLowerCase() === discrepancy.requested.toLowerCase()) return null;
  return { requested: discrepancy.requested, observed };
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
  const matchedIntakeState = INTAKE_STATES.find((s) => s.toLowerCase() === rawState.toLowerCase()) ?? null;
  const stateCatalog = catalog.filter((l) => l.group === "state");
  let normalizedState = matchedIntakeState ?? rawState;
  if (!matchedIntakeState) {
    errors.push(`state "${rawState}" is not an intake state (allowed: ${INTAKE_STATES.join(", ")})`);
  } else if (stateCatalog.length > 0) {
    const catalogEntry = stateCatalog.find((l) => l.name.toLowerCase() === matchedIntakeState.toLowerCase());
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
      const matched = issueTypes.find((t) => t.toLowerCase() === rawType.toLowerCase());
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

  return {
    ok: errors.length === 0,
    errors,
    normalized: {
      title: rawTitle,
      body: rawBody,
      type: normalizedType,
      state: normalizedState,
      labels: checked.labels,
      createLabels: createLabels(normalizedState, checked.labels),
    },
  };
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
    : (obsLabels.find((l) => stateNames.some((s) => s.toLowerCase() === l.toLowerCase())) ?? null);
  const observedPriorities = obsLabels.length > 0
    ? obsLabels.filter((l) => priorityNames.some((p) => p.toLowerCase() === l.toLowerCase()))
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
    if (!observedType || observedType.toLowerCase() !== reqType.toLowerCase()) {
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
    if (!observedState || observedState.toLowerCase() !== reqState.toLowerCase()) {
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
    : (reqLabels.find((l) => priorityNames.some((p) => p.toLowerCase() === l.toLowerCase())) ?? null);
  if (observedPriorities.length > 1) {
    differences.push({
      field: "priority",
      requested: reqPriority,
      observed: observedPriorities,
      message: `priority: observed multiple priority labels (${observedPriorities.join(", ")})`,
    });
  } else if (reqPriority) {
    if (!observedPriority || observedPriority.toLowerCase() !== reqPriority.toLowerCase()) {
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
    if (observedMilestone == null || String(observedMilestone).toLowerCase() !== String(reqMs).toLowerCase()) {
      differences.push({
        field: "milestone",
        requested: reqMs,
        observed: observedMilestone,
        message: `milestone: requested "${reqMs}", observed ${observedMilestone != null ? `"${observedMilestone}"` : "none"}`,
      });
    }
  }

  if (Array.isArray(requested?.projects) && requested.projects.length > 0) {
    const missing = requested.projects.filter((p) => !observedProjects.some((o) => o.toLowerCase() === String(p).toLowerCase()));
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
