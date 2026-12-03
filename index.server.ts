import type { PluginServerContext } from "@getpaseo/plugin/server";
import { approvePr, boardIssues, boardPrs, configSchema, getConfig, moveIssue, prSummary, saveConfig } from "./shared/contracts";
import * as board from "./server/board";
import { configPath, readConfig, writeConfig } from "./server/config";
import { whoami } from "./server/gh";

export default function contribute(server: PluginServerContext) {
  server.handle(getConfig, async () => {
    try {
      const config = await readConfig();
      return { config, path: configPath(), user: await whoami().catch(() => null), error: null };
    } catch (e) {
      return { config: configSchema.parse({}), path: configPath(), user: null, error: (e as Error).message };
    }
  });
  server.handle(saveConfig, async (config) => {
    await writeConfig(config);
    return { ok: true as const };
  });
  server.handle(boardIssues, async () => ({ issues: await board.listIssues() }));
  server.handle(moveIssue, ({ number, to }) => board.moveIssue(number, to));
  server.handle(boardPrs, async () => ({ prs: await board.listPrs() }));
  server.handle(approvePr, async ({ number, headSha }) => {
    await board.approvePr(number, headSha);
    return { ok: true as const };
  });
  server.handle(prSummary, ({ number }) => board.summarize(number));
  return () => {};
}
