import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  apmSettings, approvePr, boardIssues, boardPrs, checkRepos, commentIssue, GH_SIGNED_OUT, legacyConfig, listRepos, moveIssue, prSummary,
  repoWorkflows, selfApprovePr, whoami,
} from "./shared/contracts";
import * as board from "./server/board";
import { readLegacy, readSettings, useStore } from "./server/config";
import { gh, whoami as ghWhoami } from "./server/gh";
import { allWorkflows, clearWorkflowCache } from "./server/workflow";

export default function contribute(server: PluginServerContext) {
  useStore(server.registerSettings(apmSettings));
  server.handle(whoami, async () => {
    try {
      return { user: await ghWhoami(), error: null };
    } catch (e) {
      // user null with no error means "gh is not signed in"; any other failure is reported as the error.
      const message = (e as Error).message;
      return { user: null, error: message === GH_SIGNED_OUT ? null : message };
    }
  });
  // Every repository must exist and be readable with this gh login before the settings are saved.
  server.handle(checkRepos, async ({ repos, ghUser, ghPath }) => {
    const failed = await Promise.all(repos.map((repo) =>
      gh(["repo", "view", repo, "--json", "name"], undefined, { ghUser, ghPath }).then(() => null, (e: Error) => {
        if (e.message === GH_SIGNED_OUT) throw e;
        return repo;
      })));
    return { missing: failed.filter((r): r is string => !!r) };
  });
  server.handle(legacyConfig, () => readLegacy());
  server.handle(repoWorkflows, async () => {
    const { repos } = await readSettings();
    clearWorkflowCache();
    return { workflows: await allWorkflows(repos) };
  });
  server.handle(listRepos, async () => ({ repos: await board.listRepos() }));
  server.handle(boardIssues, async () => {
    const { items, errors, states, blocked } = await board.listIssues();
    return { issues: items, errors, states, blocked };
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
