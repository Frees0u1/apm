import type { PluginServerContext } from "@getpaseo/plugin/server";
import { approvePr, boardIssues, boardPrs, configSchema, commentIssue, getConfig, GH_SIGNED_OUT, listRepos, moveIssue, prSummary, saveConfig } from "./shared/contracts";
import * as board from "./server/board";
import { configPath, readConfig, writeConfig } from "./server/config";
import { gh, whoami } from "./server/gh";

export default function contribute(server: PluginServerContext) {
  server.handle(getConfig, async () => {
    try {
      const config = await readConfig();
      // user null with no error means "gh is not signed in"; any other gh failure is reported as the error.
      let error: string | null = null;
      const user = await whoami().catch((e: Error) => {
        if (e.message !== GH_SIGNED_OUT) error = e.message;
        return null;
      });
      return { config, path: configPath(), user, error };
    } catch (e) {
      return { config: configSchema.parse({}), path: configPath(), user: null, error: (e as Error).message };
    }
  });
  server.handle(saveConfig, async (config) => {
    if (config.repo) {
      await gh(["repo", "view", config.repo, "--json", "name"], undefined, config).catch((e: Error) => {
        throw e.message === GH_SIGNED_OUT ? e : new Error(`Repository not found, or you have no access: ${e.message}`);
      });
    }
    await writeConfig(config);
    return { ok: true as const };
  });
  server.handle(listRepos, async () => ({ repos: await board.listRepos() }));
  server.handle(boardIssues, async () => ({ issues: await board.listIssues() }));
  server.handle(moveIssue, ({ number, to, reason, needed }) => board.moveIssue(number, to, { reason, needed }));
  server.handle(commentIssue, async ({ number, body }) => {
    await board.commentIssue(number, body);
    return { ok: true as const };
  });
  server.handle(boardPrs, async () => ({ prs: await board.listPrs() }));
  server.handle(approvePr, async ({ number, headSha }) => {
    await board.approvePr(number, headSha);
    return { ok: true as const };
  });
  server.handle(prSummary, ({ number }) => board.summarize(number));
  return () => {};
}
