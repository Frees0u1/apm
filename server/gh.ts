import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GH_SIGNED_OUT, type Settings } from "../shared/contracts.ts";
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

const tokens = new Map<string, Promise<string>>();
// Empty ghUser returns undefined so gh uses its active account.
function userToken(c: Pick<Settings, "ghUser" | "ghPath">): Promise<string> | undefined {
  if (!c.ghUser) return undefined;
  const key = `${c.ghPath}\0${c.ghUser}`;
  if (!tokens.has(key)) {
    tokens.set(key, run(c.ghPath, ["auth", "token", "--user", c.ghUser], { env: cleanEnv() }).then((r) => r.stdout.trim()));
    tokens.get(key)!.catch(() => tokens.delete(key));
  }
  return tokens.get(key);
}

// `settings` checks settings before they are saved; otherwise the saved ones are used.
export async function gh(args: string[], input?: string, settings?: Pick<Settings, "ghUser" | "ghPath">): Promise<string> {
  checkGhWrite(args, { input });
  const c = settings ?? (await readSettings());
  const env = cleanEnv();
  try {
    const token = await userToken(c);
    if (token) env.GH_TOKEN = token;
    const child = run(c.ghPath, args, { env, maxBuffer: 8 * 1024 * 1024 });
    if (input !== undefined) child.child.stdin?.end(input);
    return (await child).stdout;
  } catch (e) {
    const err = e as { code?: string; stderr?: string; stdout?: string; message: string };
    if (err.code === "ENOENT") throw new Error(`gh not found (${c.ghPath}). Install the GitHub CLI or set ghPath in Settings.`);
    const text = err.stderr || err.stdout ? ghErrorText(err.stderr ?? "", err.stdout) : err.message.trim();
    throw new Error(signedOut(text) ? GH_SIGNED_OUT : text);
  }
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
