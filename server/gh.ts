import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GH_SIGNED_OUT, type GhAccountsResult, type Settings } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { ghErrorText, signedOut } from "./logic.ts";
import { readSettings } from "./config.ts";
import { checkGhWrite } from "./gh-write-privacy.mjs";

const run = promisify(execFile);

// Ignore tokens from the environment: the daemon may have inherited another identity (e.g. an automation bot); personal actions must use the user's own login.
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
};

type TokenRun = (path: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
let tokenRun: TokenRun = (path, args, opts) => run(path, args, opts);
// For tests: replaces the `gh auth token` process. Returns the function that puts the old one back.
export function useRun(f: TokenRun): () => void {
  const old = tokenRun;
  tokenRun = f;
  return () => { tokenRun = old; };
}
export const tokenKeys = (): string[] => [...tokens.keys()];
const tokens = new Map<string, Promise<string>>();
// Empty ghUser returns undefined so gh uses its active account.
function userToken(c: Pick<Settings, "ghUser" | "ghPath">): Promise<string> | undefined {
  if (!c.ghUser) return undefined;
  const key = `${c.ghPath}\0${c.ghUser}`;
  // A changed account or path leaves the old tokens behind: only the current key stays.
  for (const k of [...tokens.keys()]) if (k !== key) tokens.delete(k);
  if (!tokens.has(key)) {
    const p = tokenRun(c.ghPath, ["auth", "token", "--user", c.ghUser], { env: cleanEnv() }).then((r) => r.stdout.trim());
    tokens.set(key, p);
    p.catch(() => { if (tokens.get(key) === p) tokens.delete(key); });
  }
  return tokens.get(key);
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
let doFetch: FetchFn = (url, init) => fetch(url, init);
// For tests: replaces the in-process fetch (no network). Returns the function that puts the old one back.
export function useFetch(f: FetchFn): () => void {
  const old = doFetch;
  doFetch = f;
  return () => { doFetch = old; };
}
const FETCH_TIMEOUT_MS = 15_000;

export type FetchRoute = { url: string; method: "GET" | "POST"; headers: Record<string, string>; body?: string; field?: string };
const REST_PATH = /^[\w./%?=&,:@+~-]+$/;
// Allowlist of the read-only `gh api` shapes that in-process fetch answers with the text gh would print. null: use the gh subprocess.
//   gh api <path> [-X GET] [-H "Accept: …"] [--jq .<field>]
//   gh api graphql -f query=<not a mutation> [-f name=value …]
export function fetchRoute(args: string[]): FetchRoute | null {
  if (args[0] !== "api" || args.length < 2) return null;
  const target = args[1];
  if (target.startsWith("-")) return null;
  const headers: Record<string, string> = {};
  let field: string | undefined;
  const fields: [string, string][] = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i], v = args[i + 1];
    if (a === "-X" && v === "GET" && target !== "graphql") { i++; continue; }
    if (a === "-H" && v !== undefined && target !== "graphql") {
      const m = /^Accept:\s*(\S.*)$/i.exec(v);
      if (!m) return null;
      headers.Accept = m[1].trim();
      i++; continue;
    }
    if (a === "--jq" && v !== undefined && target !== "graphql" && field === undefined) {
      const m = /^\.([A-Za-z_]\w*)$/.exec(v);
      if (!m) return null;
      field = m[1];
      i++; continue;
    }
    if (a === "-f" && v !== undefined && target === "graphql") {
      const eq = v.indexOf("=");
      if (eq < 1) return null;
      const key = v.slice(0, eq);
      // gh lets a repeated key win last, sends operationName at the top level and builds arrays and objects from key[]= and key[a]=:
      // those shapes stay with gh so a read query cannot hide a mutation and the body stays what gh sends.
      if (!/^[A-Za-z_]\w*$/.test(key) || key === "operationName" || fields.some(([k]) => k === key)) return null;
      fields.push([key, v.slice(eq + 1)]);
      i++; continue;
    }
    return null;
  }
  if (target !== "graphql") {
    if (!REST_PATH.test(target)) return null;
    return { url: `https://api.github.com/${target.replace(/^\/+/, "")}`, method: "GET", headers, field };
  }
  const query = fields.find(([k]) => k === "query")?.[1];
  // A mutation (also in a later operation of a multi-operation document) stays on the subprocess.
  if (!query || /\bmutation\b/i.test(query) || /\bsubscription\b/i.test(query)) return null;
  const variables = Object.fromEntries(fields.filter(([k]) => k !== "query"));
  return { url: "https://api.github.com/graphql", method: "POST", headers, body: JSON.stringify({ query, variables }) };
}

// The text gh prints for the route, or null when the request failed or the answer is not what gh would print (the caller then runs gh).
async function fetched(route: FetchRoute, token: string, drop: () => void): Promise<string | null> {
  try {
    const res = await doFetch(route.url, {
      method: route.method,
      headers: { "User-Agent": "apm-board", "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github+json", ...route.headers, Authorization: `Bearer ${token}`, ...(route.body ? { "Content-Type": "application/json" } : {}) },
      body: route.body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status === 401) drop();
    if (!res.ok) return null;
    const text = await res.text();
    // GraphQL answers 200 with `errors`; gh exits non-zero then, so the call runs again with gh and fails or answers as before.
    if (route.body && (JSON.parse(text) as { errors?: unknown } | null)?.errors) return null;
    if (route.field === undefined) return text;
    const value = (JSON.parse(text) as Record<string, unknown> | null)?.[route.field];
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? `${value}\n` : null;
  } catch { return null; }
}

// `settings` checks settings before they are saved; otherwise the saved ones are used.
export async function gh(args: string[], input?: string, settings?: Pick<Settings, "ghUser" | "ghPath">): Promise<string> {
  checkGhWrite(args, { input });
  const c = settings ?? (await readSettings());
  const env = cleanEnv();
  try {
    const token = await userToken(c);
    // Only with a chosen account (a token for it): the active gh account can change under us, a cached token must not follow it.
    const route = token && input === undefined ? fetchRoute(args) : null;
    if (token && route) {
      const out = await fetched(route, token, () => { tokens.delete(`${c.ghPath}\0${c.ghUser}`); });
      if (out !== null) return out;
    }
    if (token) env.GH_TOKEN = token;
    const child = run(c.ghPath, args, { env, maxBuffer: 8 * 1024 * 1024 });
    if (input !== undefined) {
      // gh may exit before it reads its input (an early error): the write then fails with EPIPE, and the exit status reports the failure.
      child.child.stdin?.on("error", (e) => ignore("a gh that exits before reading its input reports through its exit status", e));
      child.child.stdin?.end(input);
    }
    return (await child).stdout;
  } catch (e) {
    const err = e as { code?: string; stderr?: string; stdout?: string; message: string };
    if (err.code === "ENOENT") throw new Error(`gh not found (${c.ghPath}). Install the GitHub CLI, or set its path under Settings › GitHub › Advanced.`);
    const text = err.stderr || err.stdout ? ghErrorText(err.stderr ?? "", err.stdout) : err.message.trim();
    throw new Error(signedOut(text) ? GH_SIGNED_OUT : text);
  }
}
// The signed-in accounts of `gh auth status --json hosts`. A fixed projection: only `login` and `active` of a github.com entry that is
// signed in leave this function, so a token or any other field of gh's output never reaches the client. null: not gh's JSON shape.
export function parseGhAccounts(text: string): GhAccountsResult["accounts"] | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch (e) { ignore("the doc says null means not gh's JSON shape", e); return null; }
  const hosts = (data as { hosts?: unknown } | null)?.hosts;
  if (!hosts || typeof hosts !== "object") return null;
  const entries = (hosts as Record<string, unknown>)["github.com"];
  if (!Array.isArray(entries)) return [];
  const out: GhAccountsResult["accounts"] = [];
  for (const e of entries as { state?: unknown; login?: unknown; active?: unknown }[]) {
    if (e?.state === "success" && typeof e.login === "string" && e.login) out.push({ login: e.login, active: e.active === true });
  }
  return out;
}

// Offline, gh marks each github.com entry "timeout": the account may well be signed in, so it is not "signed out".
const timedOut = (text: string): boolean => {
  try {
    const entries = (JSON.parse(text) as { hosts?: Record<string, { state?: unknown }[]> }).hosts?.["github.com"];
    return Array.isArray(entries) && entries.some((e) => e?.state === "timeout");
  } catch (e) { ignore("text that is not gh's JSON reports no timeout", e); return false; }
};
const UNREACHABLE = "gh could not reach github.com";
const projected = (text: string, accounts: GhAccountsResult["accounts"]): GhAccountsResult =>
  ({ accounts, json: true, missing: false, error: timedOut(text) ? UNREACHABLE : null });

type Exec =(path: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ stdout: string }>;
const exec: Exec = (path, args, env) => run(path, args, { env, maxBuffer: 1024 * 1024 });

// Read-only: never `--show-token`, and without a token from the environment. `detect` names the login gh would use when this gh cannot
// list accounts as JSON (an older gh); the board then offers a typed login instead of a picker.
export async function listAccounts(ghPath: string, detect: () => Promise<string | null>, runner: Exec = exec): Promise<GhAccountsResult> {
  try {
    const { stdout } = await runner(ghPath, ["auth", "status", "--hostname", "github.com", "--json", "hosts"], cleanEnv());
    const accounts = parseGhAccounts(stdout);
    if (accounts) return projected(stdout, accounts);
    return await withoutJson(detect);
  } catch (e) {
    const err = e as { code?: string; stderr?: string; stdout?: string; message: string };
    if (err.code === "ENOENT") return { accounts: [], json: true, missing: true, error: null };
    // gh exits 1 when an account is signed out, and may still print the JSON.
    const accounts = parseGhAccounts(err.stdout ?? "");
    if (accounts) return projected(err.stdout ?? "", accounts);
    if (/unknown flag|unknown shorthand/i.test(`${err.stderr ?? ""}${err.message}`)) return await withoutJson(detect);
    // No hosts at all: gh says it is not logged in.
    if (signedOut(ghErrorText(err.stderr ?? "", err.stdout))) return { accounts: [], json: true, missing: false, error: null };
    return { accounts: [], json: true, missing: false, error: ghErrorText(err.stderr ?? "", err.stdout) || err.message.trim() };
  }
}
async function withoutJson(detect: () => Promise<string | null>): Promise<GhAccountsResult> {
  const login = await detect().catch((e) => { ignore("gh login detection failed; no account is listed", e); return null; });
  return { accounts: login ? [{ login, active: true }] : [], json: false, missing: false, error: null };
}

export const ghJson = async <T>(args: string[]): Promise<T> => JSON.parse(await gh(args)) as T;

// Fresh read: every write uses this one, so an action never runs as an earlier login.
export async function whoami(): Promise<string> {
  return (await gh(["api", "user", "--jq", ".login"])).trim();
}

// For the lists and the whoami RPC only. The login is kept for 60 s per (ghPath, ghUser); an expired one is returned
// at once and refreshed in the background. Callers share one running read, and a failed read is not kept.
const LOGIN_TTL_MS = 60_000;
let loginHit: { key: string; at: number; login: string } | null = null;
let loginRead: { key: string; promise: Promise<string> } | null = null;

function startLoginRead(key: string, settings: Pick<Settings, "ghUser" | "ghPath">): Promise<string> {
  const promise = gh(["api", "user", "--jq", ".login"], undefined, settings).then((out) => out.trim());
  const mine = { key, promise };
  loginRead = mine;
  const done = () => { if (loginRead === mine) loginRead = null; };
  promise.then((login) => {
    // Only the newest read fills the entry: a slower read for older settings must not push out the current key's login.
    if (loginRead === mine) loginHit = { key, at: Date.now(), login };
    done();
  }, (e: Error) => {
    done();
    // Signed out: the last login is no longer true, so the next call reports it. Other failures keep it and retry on the next call.
    if (e.message === GH_SIGNED_OUT && loginHit?.key === key) loginHit = null;
  });
  return promise;
}

export async function cachedLogin(): Promise<string> {
  const settings = await readSettings();
  const key = `${settings.ghPath}\0${settings.ghUser}`;
  const reading = loginRead?.key === key ? loginRead.promise : null;
  if (loginHit?.key === key) {
    const { login, at } = loginHit;
    if (Date.now() - at >= LOGIN_TTL_MS && !reading) startLoginRead(key, settings).catch((e) => ignore("a failed background login read is tried again on the next call", e));
    return login;
  }
  return reading ?? startLoginRead(key, settings);
}
export async function reposOf(): Promise<string[]> {
  const { repos } = await readSettings();
  if (!repos.length) throw new Error("No repository configured yet.");
  return repos;
}
// Trust boundary: a client may only address repositories the user configured.
export async function checkRepo(repo: string): Promise<string> {
  const { repos } = await readSettings();
  if (!repos.includes(repo)) throw new Error(`${repo} is not one of the configured repositories.`);
  return repo;
}
