import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configSchema, type Config } from "../shared/contracts";

export const configPath = () => process.env.APM_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "apm", "config.json");

export async function readConfig(): Promise<Config> {
  try {
    return configSchema.parse(JSON.parse(await readFile(configPath(), "utf8")));
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return configSchema.parse({});
    throw new Error(`Invalid config file ${configPath()}: ${(e as Error).message}`);
  }
}

export async function writeConfig(config: Config): Promise<void> {
  await mkdir(dirname(configPath()), { recursive: true });
  await writeFile(configPath(), JSON.stringify(config, null, 2) + "\n");
}
