// Optional `identity: app`: agents write to GitHub as a GitHub App. The wrappers in workflow/identity/bin put an
// installation token into GH_TOKEN for gh and for git's network commands. Attribution only, not isolation:
// an agent can still reach the person's own gh login.
import { createSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KIT_ROOT } from "./config.mjs";

export const WRAPPER_DIR = path.join(KIT_ROOT, "identity", "bin");
const home = () => process.env.HOME || os.homedir();
// Per repository: client-id and app.pem, written by the person who created the App.
export const appDir = (slug) => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "apm", "app", slug.replace("/", "-"));
const cacheFile = (slug) => path.join(process.env.XDG_CACHE_HOME || path.join(home(), ".cache"), "apm", "app", `${slug.replace("/", "-")}.json`);

const b64url = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
export function appJwt(clientId, privateKey, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60; // GitHub allows 60 s of clock drift
  const body = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat, exp: iat + 9 * 60, iss: clientId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

export async function installationToken({ clientId, privateKey, repo }, fetchImpl = fetch) {
  const jwt = appJwt(clientId, privateKey);
  const call = async (p, method = "GET") => {
    const res = await fetchImpl(`https://api.github.com${p}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${jwt}`, "user-agent": "apm-flow", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status}`);
    return res.json();
  };
  const { id } = await call(`/repos/${repo}/installation`);
  const { token, expires_at } = await call(`/app/installations/${id}/access_tokens`, "POST");
  return { token, expires_at };
}

export const tokenIsFresh = (c, now = Date.now()) => Boolean(c?.token) && Date.parse(c.expires_at) - now > 5 * 60_000;

// Cached per repository because every gh/git call is a new process; cache and keys are private to the user.
export async function token(slug) {
  const file = cacheFile(slug);
  let cached;
  try {
    cached = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  if (!tokenIsFresh(cached)) {
    const dir = appDir(slug);
    cached = await installationToken({ clientId: fs.readFileSync(path.join(dir, "client-id"), "utf8").trim(), privateKey: fs.readFileSync(path.join(dir, "app.pem"), "utf8"), repo: slug });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(cached), { mode: 0o600 });
  }
  return cached.token;
}
