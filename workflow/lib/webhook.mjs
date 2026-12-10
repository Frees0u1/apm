// `apm-flow webhook secret|setup|status`: sets up and inspects the GitHub webhook that feeds the board's listener
// (docs/board.md "Live updates"). Every GitHub call goes through an injected `gh(args, { input })` that returns stdout,
// so the tests use a fake and no network. The secret travels only on gh's stdin (`--input -`), never in argv, and no
// function here returns or prints it.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { WATCHED_EVENT_LIST } from "../../shared/webhook-events.mjs";
import { formatGhError } from "./github.mjs";

export const generateSecret = () => randomBytes(32).toString("hex");

// The real gh: stdout of `gh <args>`, with `input` on stdin. Errors are scrubbed of tokens like every other gh call.
export function makeWebhookGh(root) {
  return (args, { input } = {}) => {
    try {
      return execFileSync("gh", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, input: input ?? "", stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch (err) {
      throw formatGhError(args, err);
    }
  };
}

// A 403 or 404 on the hooks API means the signed-in identity cannot administer the repository's hooks (the bot App has
// no webhook rights, workflow/lib/identity.mjs); say how to fix it instead of GitHub's bare message.
function hooksError(repo, err) {
  if (/HTTP (403|404)|Forbidden|Not Found/i.test(err.message)) {
    return new Error(`cannot manage webhooks of ${repo} (${err.message}). Run as the maintainer with repository admin rights and the admin:repo_hook scope: gh auth refresh -s admin:repo_hook`);
  }
  return err;
}

const api = (gh, repo, args, opts) => {
  try {
    return gh(["api", ...args], opts);
  } catch (err) {
    throw hooksError(repo, err);
  }
};
const hooksPath = (repo) => `repos/${repo}/hooks`;

// The hooks of a repository whose payload URL is `url`.
export function findHooks(gh, repo, url) {
  const hooks = JSON.parse(api(gh, repo, [`${hooksPath(repo)}?per_page=100`, "--paginate", "--slurp"]) || "[]").flat();
  return hooks.filter((h) => h?.config?.url === url);
}

// What a hook lacks to be set up as the listener needs it: [] when it is right. The secret is write-only on GitHub
// (hook.config.secret reads back as "********"), so it cannot be checked.
export function hookProblems(hook) {
  const events = hook.events || [];
  const problems = [];
  if (!hook.active) problems.push("inactive");
  if (hook.config?.content_type !== "json") problems.push(`content type ${hook.config?.content_type ?? "unset"}, not json`);
  const missing = WATCHED_EVENT_LIST.filter((e) => !events.includes(e));
  const extra = events.filter((e) => !WATCHED_EVENT_LIST.includes(e));
  if (missing.length) problems.push(`missing events: ${missing.join(", ")}`);
  if (extra.length) problems.push(`extra events: ${extra.join(", ")}`);
  return problems;
}

// Creates the hook, or PATCHes every hook with this URL. `secret` is required. The secret cannot be read back from
// GitHub, so an existing hook is always rewritten (also when its events already match): that is what makes setup the way
// to put a new secret in place. GitHub clears a hook's secret when an update's config omits it, so every body carries
// one. Returns { repo, actions: [{ action: "created"|"updated", id }] } (no secret).
export function setupHook(gh, repo, { url, secret }) {
  if (!url) throw new Error("setup needs --url <payload url>");
  if (!secret) throw new Error("setup needs the secret: set APM_WEBHOOK_SECRET or pass --secret-stdin (generate one with `apm-flow webhook secret`)");
  const body = { active: true, events: WATCHED_EVENT_LIST, config: { url, content_type: "json", secret } };
  const send = (method, path, payload) => JSON.parse(api(gh, repo, ["-X", method, path, "--input", "-"], { input: JSON.stringify(payload) }) || "{}");
  const existing = findHooks(gh, repo, url);
  if (!existing.length) return { repo, actions: [{ action: "created", id: send("POST", hooksPath(repo), { name: "web", ...body }).id ?? null }] };
  return { repo, actions: existing.map((h) => (send("PATCH", `${hooksPath(repo)}/${h.id}`, body), { action: "updated", id: h.id })) };
}

// One repository's report: its matching hooks (or all hooks when no url is given), each with problems and its newest delivery.
export function hookStatus(gh, repo, { url } = {}) {
  let hooks;
  if (url) hooks = findHooks(gh, repo, url);
  else hooks = JSON.parse(api(gh, repo, [`${hooksPath(repo)}?per_page=100`, "--paginate", "--slurp"]) || "[]").flat();
  return {
    repo,
    hooks: hooks.map((h) => {
      const d = JSON.parse(api(gh, repo, [`${hooksPath(repo)}/${h.id}/deliveries?per_page=1`]) || "[]")[0];
      return {
        id: h.id, url: h.config?.url ?? null, active: Boolean(h.active), contentType: h.config?.content_type ?? null,
        missing: WATCHED_EVENT_LIST.filter((e) => !(h.events || []).includes(e)),
        extra: (h.events || []).filter((e) => !WATCHED_EVENT_LIST.includes(e)),
        // With no url, a hook that subscribes to none of the watched events is someone else's (Slack, CI): shown, not judged.
        related: Boolean(url) || (h.events || []).some((e) => e === "*" || WATCHED_EVENT_LIST.includes(e)),
        problems: hookProblems(h),
        lastDelivery: d ? { at: d.delivered_at ?? null, event: d.event ?? null, status: d.status_code ?? null } : null,
      };
    }),
  };
}

// True when every repository has at least one related hook and none of them is set up wrong.
export const statusOk = (reports) => reports.every((r) => {
  const own = r.hooks.filter((h) => h.related);
  return own.length > 0 && own.every((h) => !h.problems.length);
});

export function formatStatus(reports) {
  const lines = [];
  for (const r of reports) {
    lines.push(r.repo);
    if (!r.hooks.length) lines.push("  no hook found");
    for (const h of r.hooks) {
      lines.push(`  hook ${h.id} ${h.url ?? ""}: ${h.active ? "active" : "inactive"}, content type ${h.contentType ?? "unset"}${!h.related ? "; not the board's hook (shares no watched event)" : h.problems.length ? `; PROBLEM: ${h.problems.join("; ")}` : "; ok"}`);
      const d = h.lastDelivery;
      lines.push(`    last delivery: ${d ? `${d.at ?? "?"} ${d.event ?? "?"} -> ${d.status ?? "?"}` : "none yet"}`);
    }
  }
  return lines.join("\n");
}
