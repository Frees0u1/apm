import type { PluginServerContext } from "@getpaseo/plugin/server";
import { approvePr, boardIssues, boardPrs, configSchema, commentIssue, getConfig, GH_SIGNED_OUT, listRepos, moveIssue, prSummary, saveConfig, selfApprovePr, unblockProblem } from "./shared/contracts";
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
    const problem = unblockProblem(config);
    if (problem) throw new Error(`Unblock to: ${problem}`);
    // Every repository must exist and be readable with this gh login before anything is written.
    const failed = await Promise.all(config.repos.map((repo) =>
      gh(["repo", "view", repo, "--json", "name"], undefined, config).then(() => null, (e: Error) => {
        if (e.message === GH_SIGNED_OUT) throw e;
        return repo;
      })));
    const bad = failed.filter(Boolean);
    if (bad.length) throw new Error(`Repository not found, or you have no access: ${bad.join(", ")}`);
    await writeConfig(config);
    return { ok: true as const };
  });
  server.handle(listRepos, async () => ({ repos: await board.listRepos() }));
  server.handle(boardIssues, async () => {
    const { items, errors } = await board.listIssues();
    return { issues: items, errors };
  });
  server.handle(moveIssue, ({ repo, number, to, reason, needed }) => board.moveIssue(repo, number, to, { reason, needed }));
  server.handle(commentIssue, async ({ repo, number, body, unblock }) => ({
    movedTo: await board.replyBlocked(repo, number, body, !!unblock),
  }));
  server.handle(boardPrs, async () => {
    const { items, errors } = await board.listPrs();
    return { prs: items, errors };
  });
  server.handle(approvePr, async ({ repo, number, headSha }) => {
    await board.approvePr(repo, number, headSha);
    return { ok: true as const };
  });
  server.handle(selfApprovePr, async ({ repo, number, headSha }) => {
    await board.selfApprovePr(repo, number, headSha);
    return { ok: true as const };
  });
  server.handle(prSummary, ({ repo, number }) => board.summarize(repo, number));
  return () => {};
}
