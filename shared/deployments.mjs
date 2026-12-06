// Deployment ledger schema and tolerant JSONL parser, shared by the CLI (workflow/lib/deploy.mjs) and the board
// server (server/deployments.ts) so both sides read deployments.jsonl identically.

export const DEPLOYMENTS_FILE = "deployments.jsonl";
export const DEPLOY_STATUSES = ["running", "succeeded", "failed", "needs-user"];
export const END_STATUSES = ["succeeded", "failed", "needs-user"];

// Parses one non-empty JSONL line into a normalized deployment record, or returns a warning when malformed.
export function parseDeploymentLine(line, lineNumber = 1) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: malformed JSON` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: expected a JSON object` };
  }
  if (typeof raw.id !== "string" || !raw.id.trim()) {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: missing id` };
  }
  if (typeof raw.sha !== "string" || !raw.sha.trim()) {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: missing sha` };
  }
  if (typeof raw.status !== "string" || !DEPLOY_STATUSES.includes(raw.status)) {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: invalid status "${String(raw.status ?? "")}"` };
  }
  if (typeof raw.startedAt !== "string" || !Number.isFinite(Date.parse(raw.startedAt))) {
    return { record: null, warning: `${DEPLOYMENTS_FILE}:${lineNumber}: invalid startedAt` };
  }
  return {
    record: {
      id: raw.id,
      repo: typeof raw.repo === "string" ? raw.repo : "",
      sha: raw.sha,
      ref: typeof raw.ref === "string" ? raw.ref : null,
      status: raw.status,
      startedAt: raw.startedAt,
      endedAt: typeof raw.endedAt === "string" && Number.isFinite(Date.parse(raw.endedAt)) ? raw.endedAt : null,
      actor: typeof raw.actor === "string" ? raw.actor : null,
      agentId: typeof raw.agentId === "string" ? raw.agentId : null,
      run: typeof raw.run === "string" ? raw.run : null,
      summary: typeof raw.summary === "string" ? raw.summary : null,
      links: Array.isArray(raw.links) ? raw.links.filter((x) => typeof x === "string") : [],
      failure: typeof raw.failure === "string" ? raw.failure : null,
    },
    warning: null,
  };
}

// Parses deployments.jsonl text, skips malformed lines with warnings, filters by repo (case-insensitive) when given,
// and returns deployments sorted newest first (breaking equal-timestamp ties by later file position).
export function parseDeployments(text, { repo = null, limit = null } = {}) {
  const rows = [];
  const warnings = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const { record, warning } = parseDeploymentLine(trimmed, i + 1);
    if (warning) warnings.push(warning);
    else if (record) rows.push({ record, order: i });
  }
  const wantRepo = repo ? repo.toLowerCase() : null;
  const filtered = wantRepo ? rows.filter((r) => r.record.repo.toLowerCase() === wantRepo) : rows;
  filtered.sort((a, b) => {
    const diff = Date.parse(b.record.startedAt) - Date.parse(a.record.startedAt);
    return diff !== 0 ? diff : b.order - a.order;
  });
  const sorted = filtered.map((r) => r.record);
  const deployments = Number.isInteger(limit) && limit > 0 ? sorted.slice(0, limit) : sorted;
  return { deployments, warnings };
}
