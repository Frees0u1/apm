import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "../shared/contracts";
import { readConfig } from "./config";

const run = promisify(execFile);

// 忽略环境里的令牌：daemon 可能继承了别的身份（如自动化的机器人令牌），个人操作必须用本人的登录。
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
};

const tokens = new Map<string, Promise<string>>();
// ghUser 为空时返回 undefined，让 gh 用它当前登录的账号。
function userToken(c: Config): Promise<string> | undefined {
  if (!c.ghUser) return undefined;
  const key = `${c.ghPath}\0${c.ghUser}`;
  if (!tokens.has(key)) {
    tokens.set(key, run(c.ghPath, ["auth", "token", "--user", c.ghUser], { env: cleanEnv() }).then((r) => r.stdout.trim()));
    tokens.get(key)!.catch(() => tokens.delete(key));
  }
  return tokens.get(key);
}

export async function gh(args: string[], input?: string): Promise<string> {
  const c = await readConfig();
  const env = cleanEnv();
  try {
    const token = await userToken(c);
    if (token) env.GH_TOKEN = token;
    const child = run(c.ghPath, args, { env, maxBuffer: 8 * 1024 * 1024 });
    if (input !== undefined) child.child.stdin?.end(input);
    return (await child).stdout;
  } catch (e) {
    const err = e as { code?: string; stderr?: string; message: string };
    if (err.code === "ENOENT") throw new Error(`找不到 gh（${c.ghPath}）。安装 GitHub CLI 或在配置里设置 ghPath。`);
    throw new Error((err.stderr || err.message).trim());
  }
}
export const ghJson = async <T>(args: string[]): Promise<T> => JSON.parse(await gh(args)) as T;

export async function whoami(): Promise<string> {
  return (await gh(["api", "user", "--jq", ".login"])).trim();
}
export async function repoOf(): Promise<string> {
  const { repo } = await readConfig();
  if (!repo) throw new Error("还没有配置仓库。");
  return repo;
}
