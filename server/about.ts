// About (docs/design.md 2.4.2): the effective board settings on this host, each with where it comes from, and the
// diagnostics text a person may paste in public. Every value is derived from the stored settings and the same resolvers the
// features use, never from client state, so About after a restart shows the same thing.
import os from "node:os";
import {
  GH_SIGNED_OUT, liveUpdatesState, settingsSchema,
  type AboutGroup, type AboutRow, type AboutView, type RepoWorkflow, type Settings,
} from "../shared/contracts.ts";
import { sameName } from "../shared/helpers.mjs";
import { LOCAL_CONFIG_PATTERN, machineTempPath, machineUser, privateContent } from "./github-privacy.mjs";
import type { WebhookStatus } from "./webhook.ts";
import type { WebBoardStatus } from "./web-board.ts";

export type AboutDeps = {
  settings(): Promise<Settings>;
  // The signed-in gh login; null when gh is not signed in; rejects with any other failure (for example no gh at the path).
  login(): Promise<string | null>;
  webhook(): WebhookStatus;
  web(): WebBoardStatus;
  checkouts(): Promise<{ repo: string; path: string | null; source: "settings" | "registry" | "workspace" | null }[]>;
  workflows(repos: string[]): Promise<RepoWorkflow[]>;
  // The board plugin's version; the bundled apm-flow ships in the same package, so it is the same version.
  version(): string | null;
};
// home and hostname default to this machine's. `scrub` lists values from the settings (the secret, a custom listener
// address, the Payload URL, a custom gh path, checkout paths) that are removed from any text wherever they appear.
export type Home = { home?: string; hostname?: string; user?: string; uid?: number; scrub?: string[] };

const REDACTED = "<redacted>";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Replaces what must not be pasted in public: a credential, a home path, a path into local configuration, this machine's
// hostname and a local network address. A line that the shared check (privateContent) still flags is replaced whole, so
// the original text is never returned.
export function redact(text: string, opts: Home = {}): string {
  const home = opts.home ?? os.homedir();
  const hostname = opts.hostname ?? os.hostname();
  const { user, uid } = opts.user !== undefined || opts.uid !== undefined ? { user: opts.user, uid: opts.uid } : machineUser();
  const temp = machineTempPath({ user, uid }, "gi");
  // The exact home folder goes first: the general patterns below stop at a space, and a home name can contain one.
  // A temp path with the user name or user id goes before the configured values: a checkout below the temp root would
  // otherwise lose the root, and the pattern would no longer see the token after it.
  const source = temp ? text.replace(temp, REDACTED) : text;
  let out = home ? source.replace(new RegExp(`${escape(home)}[^\\n"'\`]*`, "g"), REDACTED) : source;
  // Short values are left alone: as a substring they would redact common words and show which word the value is.
  for (const v of [...(opts.scrub ?? [])].filter((s) => s.length >= 8).sort((a, b) => b.length - a.length)) out = out.split(v).join(REDACTED);
  out = out
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/gi, REDACTED)
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{20,}/gi, REDACTED)
    .replace(/(?:\/Users\/|\/home\/)[^\s"'`]*|[A-Za-z]:\\Users\\[^\s"'`]*/gi, REDACTED)
    .replace(new RegExp(`(?:${LOCAL_CONFIG_PATTERN})[^\\s"'\`]*`, "gi"), REDACTED)
    .replace(/\b(?:localhost|0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b(?::\d+)?/gi, REDACTED);
  if (hostname && hostname.length > 3) out = out.replace(new RegExp(escape(hostname), "gi"), REDACTED);
  return out.split("\n").map((line) => (privateContent(line, { home, hostname, user, uid }).length ? REDACTED : line)).join("\n");
}

const row = (r: Partial<AboutRow> & Pick<AboutRow, "label" | "value" | "copy">): AboutRow => ({ source: null, problem: null, repair: null, ...r });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function read(opts: Home, rows: () => Promise<AboutRow[]>): Promise<AboutGroup> {
  try {
    // A problem text can carry a path or a token from a failed command, so it is redacted before it leaves the server.
    return { ok: true, error: null, rows: (await rows()).map((r) => ({ ...r, problem: r.problem === null ? null : redact(r.problem, opts) })) };
  } catch (e) {
    return { ok: false, error: redact(message(e), opts), rows: [] };
  }
}

export async function buildAbout(deps: AboutDeps, opts: Home = {}): Promise<AboutView> {
  const settings = deps.settings();
  // The settings are read once; every group that needs them awaits the same read, so a failure reaches each of them.
  const defaults = settingsSchema.parse({});
  // Texts that a failed command or file read produced are scrubbed of the configured values too.
  opts = await settings.then((s) => {
    const webBare = s.web.host.replace(/^\[|\]$/g, "");
    const webScrub = [`${s.web.host}:${s.web.port}`];
    if (webBare.includes(":")) webScrub.push(`[${webBare}]:${s.web.port}`);
    if (s.web.host !== defaults.web.host) {
      webScrub.push(s.web.host);
      if (s.web.host.length < 8) webScrub.push(`listen on ${s.web.host}:${s.web.port}`, `listen on ${s.web.host}`);
      if (webBare !== s.web.host) webScrub.push(webBare);
    }
    return {
      ...opts,
      scrub: [s.webhook.secret, s.webhook.publicUrl, `${s.webhook.host}:${s.webhook.port}`, ...(s.webhook.host === defaults.webhook.host ? [] : [s.webhook.host]),
        ...webScrub,
        ...(s.ghPath === defaults.ghPath ? [] : [s.ghPath]), ...Object.values(s.statsCheckouts)],
    };
  }, () => opts);

  const github = read(opts, async () => {
    const s = await settings;
    let login: string | null = null;
    let failure: string | null = null;
    try {
      login = await deps.login();
    } catch (e) {
      failure = message(e) === GH_SIGNED_OUT ? null : message(e);
    }
    let accountSource: AboutRow["source"] = null;
    if (login) accountSource = s.ghUser ? "user" : "detected";
    let accountCopy = "not signed in";
    if (login) accountCopy = "signed in";
    else if (failure) accountCopy = "can't read";
    return [
      row({
        label: "Account", source: accountSource,
        value: login ?? (failure ? "Can't read the account" : "Not signed in"), copy: accountCopy,
        problem: login ? null : failure ?? "gh is not signed in", repair: login ? null : "github",
      }),
      row({ label: "gh command", value: s.ghPath, copy: s.ghPath === defaults.ghPath ? "default" : "custom", source: s.ghPath === defaults.ghPath ? "default" : "user" }),
    ];
  });

  const live = read(opts, async () => {
    const { webhook: w } = await settings;
    const d = defaults.webhook;
    const status = deps.webhook();
    const state = liveUpdatesState(w, status);
    const standard = w.host === d.host && w.port === d.port && w.path === d.path;
    const broken = state.state === "Needs repair" || (w.enabled && state.state === "Set up");
    const why = state.state === "Set up" ? "Live updates need a secret and a Payload URL"
      : status.error ?? (!status.listening ? "The listener is not running" : "GitHub's last delivery was rejected");
    return [
      row({ label: "Live updates", value: w.enabled ? "On" : "Off", copy: w.enabled ? "on" : "off", source: w.enabled ? "user" : "default" }),
      row({ label: "Listener address", value: `${w.host}:${w.port}${w.path}`, copy: standard ? "default" : "custom", source: standard ? "default" : "user" }),
      row({ label: "Delivery", value: state.state, copy: state.state.toLowerCase(), problem: broken ? why : null, repair: broken ? "live" : null }),
      row({ label: "Secret", value: w.secret ? "Set" : "Not set", copy: w.secret ? "set" : "not set", source: w.secret ? "user" : "default" }),
      row({ label: "Payload URL", value: w.publicUrl ? "Set" : "Not set", copy: w.publicUrl ? "set" : "not set", source: w.publicUrl ? "user" : "default" }),
    ];
  });

  const repository = read(opts, async () => {
    const { repos } = await settings;
    const [found, flows] = await Promise.all([deps.checkouts(), deps.workflows(repos)]);
    return repos.flatMap((repo) => {
      const c = found.find((x) => sameName(x.repo, repo));
      const w = flows.find((x) => sameName(x.repo, repo));
      let via: AboutRow["source"] = null;
      if (c?.source === "settings") via = "user";
      else if (c?.source) via = "detected";
      return [
        row({
          label: `${repo} checkout`, value: c?.path ?? "Not found", copy: c?.path ? `found (${c.source})` : "not found", source: c?.path ? via : null,
          problem: c?.path ? null : "No checkout found on this host", repair: c?.path ? null : "stats",
        }),
        row({
          label: `${repo} workflow file`, value: w?.file ?? "Not configured, using defaults", copy: w?.file ?? "defaults", source: w?.file ? "detected" : "default",
          problem: w?.error ?? null,
        }),
      ];
    });
  });

  const apm = read(opts, async () => {
    const v = deps.version();
    const rows: AboutRow[] = [row({ label: "Board plugin and apm-flow", value: v ?? "Unknown", copy: v ?? "unknown", source: "detected" })];
    const w = await settings.then((s) => s.web, () => null);
    if (w) {
      const status = deps.web();
      const dw = defaults.web;
      const standard = w.host === dw.host && w.port === dw.port;
      const addr = standard ? "default" : "custom";
      let value = "Not listening";
      let copy = `not listening (${addr})`;
      if (!w.enabled) {
        value = "Off";
        copy = "off";
      } else if (status.listening) {
        value = status.address ? `Listening on ${status.address}` : "Listening";
        copy = `listening (${addr})`;
      }
      const problem = status.error ?? (w.enabled && !status.listening ? "The web board listener is not running" : null);
      rows.push(row({ label: "Web board", value, copy, source: w.enabled ? "user" : "default", problem, repair: problem ? "web" : null }));
    }
    return rows;
  });

  const [g, l, r, a] = await Promise.all([github, live, repository, apm]);
  const secretSet = await settings.then((s) => s.webhook.secret.length > 0, () => false);
  const view = { github: g, live: l, repository: r, apm: a, secretSet };
  return { ...view, text: diagnosticsText(view, opts) };
}

const TITLES = { github: "GitHub", live: "Live updates", repository: "Repository", apm: "APM" } as const;

// The text of Copy diagnostics. It is built only from each row's `copy` (an allowlisted summary: a path becomes found or not
// found, a custom address becomes `custom`, the secret and the Payload URL become set or not set) and from problem texts that
// are already redacted. The finished text is redacted again and then checked with `privateContent`.
export function diagnosticsText(view: Pick<AboutView, "github" | "live" | "repository" | "apm">, opts: Home = {}): string {
  const lines = ["APM board diagnostics"];
  for (const key of ["github", "live", "repository", "apm"] as const) {
    const g = view[key];
    lines.push("", TITLES[key]);
    if (!g.ok) {
      lines.push(`- Could not read: ${g.error ?? "unknown error"}`);
      continue;
    }
    for (const r of g.rows) {
      lines.push(`- ${r.label}: ${r.copy}${r.source ? ` (${r.source})` : ""}`);
      if (r.problem) lines.push(`  Problem: ${r.problem}`);
    }
  }
  // No `scrub` here: the allowlisted lines are not untrusted, and replacing a short secret as a substring of them would
  // show which word it is. Problem texts and group errors were scrubbed when they were read.
  return redact(lines.join("\n"), { ...opts, scrub: [] });
}
