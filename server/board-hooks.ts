// Routing for Paseo agent lifecycle hooks and engine tick notifications (index.server.ts).
// Keeps supervisor repo resolution and tick-driven boardChanges deduplication pure and testable.

export type HookAgent = {
  id?: string;
  metadata?: Record<string, unknown>;
  labels?: Record<string, unknown>;
};

export type NudgeOpts = { refreshGithub?: boolean; signal?: boolean };

export type BoardHooksDeps = {
  repos: () => Promise<string[]>;
  supervisorOf: (repo: string) => string | null;
  fingerprint: (repo: string) => string | null;
  apmChanged: (repo: string) => void;
  lineTicked: (repo: string) => void;
  notifyBoard: (repo: string, events: string[]) => void;
  nudge: (repo?: string, opts?: NudgeOpts) => void;
  brokerNow: (repo: string) => void;
};

export const isRunAgent = (agent: HookAgent): boolean =>
  typeof agent.metadata?.["apm.run"] === "string";

const stringField = (rec: Record<string, unknown> | undefined, key: string): string | undefined => {
  const v = rec?.[key];
  return typeof v === "string" && v ? v : undefined;
};

export async function resolveAgentRepo(
  agent: HookAgent,
  repos: () => Promise<string[]>,
  supervisorOf: (repo: string) => string | null,
): Promise<string | undefined> {
  const fromMeta = stringField(agent.metadata, "apm.repo");
  if (fromMeta) return fromMeta;
  const fromLabel = stringField(agent.labels, "apm.repo");
  if (fromLabel) return fromLabel;
  if (typeof agent.id === "string" && agent.id) {
    for (const repo of await repos()) {
      if (supervisorOf(repo) === agent.id) return repo;
    }
  }
  return undefined;
}

export function isSupervisorAgent(
  agent: HookAgent,
  repo: string | undefined,
  supervisorOf: (repo: string) => string | null,
): boolean {
  if (agent.metadata?.["apm.role"] === "supervisor" || agent.labels?.["apm.role"] === "supervisor") return true;
  if (repo && typeof agent.id === "string" && agent.id && supervisorOf(repo) === agent.id) return true;
  return false;
}

export function createBoardHooks(deps: BoardHooksDeps) {
  const lastFingerprints = new Map<string, string | null>();

  async function supervisorRepo(agent: HookAgent): Promise<string | undefined> {
    const repo = await resolveAgentRepo(agent, deps.repos, deps.supervisorOf);
    return repo && isSupervisorAgent(agent, repo, deps.supervisorOf) ? repo : undefined;
  }

  return {
    // A repository left the settings: its last fingerprint goes.
    forgetRepo(repo: string) { lastFingerprints.delete(repo); },

    async onTurnAfter(agent: HookAgent) {
      if (isRunAgent(agent)) {
        deps.nudge(stringField(agent.metadata, "apm.repo"));
        return;
      }
      const repo = await supervisorRepo(agent);
      if (repo) {
        deps.apmChanged(repo);
        deps.nudge(repo, { refreshGithub: true, signal: true });
      }
    },

    async onCloseAfter(agent: HookAgent) {
      if (isRunAgent(agent)) {
        deps.nudge(stringField(agent.metadata, "apm.repo"));
        return;
      }
      const repo = await supervisorRepo(agent);
      if (repo) {
        deps.apmChanged(repo);
        deps.nudge(repo);
      }
    },

    async onPermissionBefore(agent: HookAgent) {
      if (isRunAgent(agent)) {
        const repo = stringField(agent.metadata, "apm.repo");
        if (repo) deps.brokerNow(repo);
        return;
      }
      const repo = await supervisorRepo(agent);
      if (repo) deps.brokerNow(repo);
    },

    onTick(repo: string) {
      deps.lineTicked(repo);
      deps.apmChanged(repo);
      const next = deps.fingerprint(repo);
      const prev = lastFingerprints.get(repo);
      if (lastFingerprints.has(repo) && next !== prev) deps.notifyBoard(repo, []);
      lastFingerprints.set(repo, next);
    },
  };
}
