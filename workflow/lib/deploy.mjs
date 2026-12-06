// Host-local deployment ledger in the repository's state directory: deployments.jsonl.
// One JSON line per deployment, appended on --start and updated in place on --end under a state-dir mutex and
// atomic temp-file rename (the same concurrency pattern agents.md uses in workflow/lib/ledger.mjs).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEPLOYMENTS_FILE, DEPLOY_STATUSES, END_STATUSES, parseDeployments } from "../../shared/deployments.mjs";
import { withMutex } from "./overseer.mjs";

export { DEPLOYMENTS_FILE, DEPLOY_STATUSES, END_STATUSES, parseDeployments };
export const DEPLOYMENTS_MUTEX = "deployments.jsonl.lock";

// Short hash plus start time, unique even for back-to-back retries of the same sha in the same millisecond.
export function generateDeploymentId(sha, startedAt) {
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const hash = crypto
    .createHash("sha256")
    .update(`${sha}:${startedAt}:${crypto.randomBytes(6).toString("hex")}`)
    .digest("hex")
    .slice(0, 7);
  return `${hash}-${stamp}`;
}

function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function withDeploymentsLock(dir, now, fn) {
  let r = withMutex(dir, now, fn, DEPLOYMENTS_MUTEX);
  for (let i = 0; r?.busy && i < 20; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    r = withMutex(dir, Date.now(), fn, DEPLOYMENTS_MUTEX);
  }
  if (r?.busy) throw new Error(`${DEPLOYMENTS_FILE} is being written by another apm-flow; try again`);
  return r;
}

// Appends a new `running` deployment line to deployments.jsonl and returns the created record.
export function recordStart(dir, { repo = "", sha, ref = null, actor = null, agentId = null, run = null, now = Date.now() } = {}) {
  if (typeof sha !== "string" || !sha.trim() || /\s/.test(sha)) {
    throw new Error("--sha must be a non-empty commit sha with no whitespace");
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, DEPLOYMENTS_FILE);
  return withDeploymentsLock(dir, now, () => {
    const startedAt = new Date(now).toISOString();
    const record = {
      id: generateDeploymentId(sha, startedAt),
      repo: repo || "",
      sha,
      ref: ref || null,
      status: "running",
      startedAt,
      endedAt: null,
      actor: actor || null,
      agentId: agentId || null,
      run: run || null,
      summary: null,
      links: [],
      failure: null,
    };
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const prefix = old.length > 0 && !old.endsWith("\n") ? `${old}\n` : old;
    atomicWrite(file, `${prefix}${JSON.stringify(record)}\n`);
    return record;
  });
}

// Updates an existing `running` deployment line in place with its final status and metadata.
export function recordEnd(dir, { id, status, summary = null, links = [], failure = null, actor = null, agentId = null, run = null, now = Date.now() } = {}) {
  if (typeof id !== "string" || !id.trim()) throw new Error("--id is required");
  if (!END_STATUSES.includes(status)) throw new Error(`--status must be one of: ${END_STATUSES.join(", ")}`);
  const file = path.join(dir, DEPLOYMENTS_FILE);
  if (!fs.existsSync(dir)) throw new Error(`deployment ${id} not found`);
  return withDeploymentsLock(dir, now, () => {
    if (!fs.existsSync(file)) throw new Error(`deployment ${id} not found`);
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    let matchIndex = -1;
    let existing = null;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.id === id) {
          matchIndex = i;
          existing = parsed;
        }
      } catch {
        // Leave malformed lines untouched.
      }
    }
    if (matchIndex < 0 || !existing) throw new Error(`deployment ${id} not found`);
    if (typeof existing.sha !== "string" || !existing.sha.trim() || typeof existing.startedAt !== "string" || !Number.isFinite(Date.parse(existing.startedAt))) {
      throw new Error(`deployment ${id} is malformed in ${DEPLOYMENTS_FILE}`);
    }
    if (existing.status !== "running") {
      throw new Error(`deployment ${id} already ended (${existing.status}); start a new deployment for a retry`);
    }
    const existingLinks = Array.isArray(existing.links) ? existing.links.filter((x) => typeof x === "string") : [];
    const addedLinks = Array.isArray(links) ? links.filter((x) => typeof x === "string" && x.length > 0) : [];
    const updated = {
      id: existing.id,
      repo: typeof existing.repo === "string" ? existing.repo : "",
      sha: existing.sha,
      ref: typeof existing.ref === "string" ? existing.ref : null,
      status,
      startedAt: existing.startedAt,
      endedAt: new Date(now).toISOString(),
      actor: actor ?? (typeof existing.actor === "string" ? existing.actor : null),
      agentId: agentId ?? (typeof existing.agentId === "string" ? existing.agentId : null),
      run: run ?? (typeof existing.run === "string" ? existing.run : null),
      summary: summary ?? (typeof existing.summary === "string" ? existing.summary : null),
      links: [...existingLinks, ...addedLinks],
      failure: failure ?? (typeof existing.failure === "string" ? existing.failure : null),
    };
    lines[matchIndex] = JSON.stringify(updated);
    atomicWrite(file, `${lines.join("\n")}\n`);
    return updated;
  });
}

// Read-only lookup of a repository's state directory by owner/name (case-insensitive, matching server/overseer.ts).
export function statePathForRepo(repo, env = process.env) {
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes("..")) {
    throw new Error(`invalid repository name "${String(repo ?? "")}": expected owner/name`);
  }
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  const root = path.join(base, "apm");
  const want = repo.replace("/", "-").toLowerCase();
  try {
    const names = fs.readdirSync(root);
    const hit = names.find((n) => n.toLowerCase() === want);
    if (hit) return path.join(root, hit);
  } catch {
    // Root does not exist yet.
  }
  return path.join(root, repo.replace("/", "-"));
}

// Reads deployments.jsonl read-only; returns { deployments, warnings } (empty when absent).
export function listDeployments(dir, { repo = null, limit = null } = {}) {
  const file = dir ? path.join(dir, DEPLOYMENTS_FILE) : null;
  if (!file) return { deployments: [], warnings: [] };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return { deployments: [], warnings: [] };
    throw e;
  }
  return parseDeployments(text, { repo, limit });
}

export function formatDeployments(deployments) {
  if (!deployments.length) return "(no deployments)";
  return deployments
    .map((d) => {
      const detail = d.status === "failed" || d.status === "needs-user" ? d.failure || d.summary || "" : d.summary || "";
      const parts = [d.id, d.status.padEnd(10), d.sha.slice(0, 7), d.ref || "-", d.startedAt];
      if (detail) parts.push(detail);
      return parts.join("  ");
    })
    .join("\n");
}
