// Helpers for the "Start now" -> already-running confirmation dialog and waiting for agentId readiness (issue #228).
export const WAIT_AGENT_POLL_MS = 400;
export const WAIT_AGENT_TIMEOUT_MS = 10_000;
const TERMINAL_RUN_STATES = new Set(["recorded", "failed", "lost", "no_report", "cancelled"]);

export type AlreadyRunningTarget = {
  repo: string;
  issue: number;
  run: string | null;
  state: string | null;
  agentId: string | null;
};

export function alreadyRunningDescription(issue: number, state: string | null, run: string | null): string {
  const runSuffix = run ? ` (run ${run})` : "";
  if (state === "queued" || state === "starting") {
    return `An implementer for #${issue} is already ${state}${runSuffix}. Wait for its conversation to start and open it?`;
  }
  return `An implementer for #${issue} is already running${runSuffix}. Open its conversation?`;
}

export type WaitForRunAgentResult =
  | { status: "ready"; agentId: string }
  | { status: "ended"; state: string }
  | { status: "timeout"; state: string | null }
  | { status: "aborted" };

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Polls `apm.run.get` until the run gets a Paseo agentId, terminates without one, times out, or is aborted.
export async function waitForRunAgent(opts: {
  repo: string;
  run: string;
  initialState?: string | null;
  getRun: (input: { repo: string; run: string }) => Promise<{ run: Record<string, unknown> }>;
  signal?: AbortSignal;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<WaitForRunAgentResult> {
  const pollMs = opts.pollMs ?? WAIT_AGENT_POLL_MS;
  const timeoutMs = opts.timeoutMs ?? WAIT_AGENT_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;
  let lastState = opts.initialState ?? null;

  while (true) {
    if (opts.signal?.aborted) return { status: "aborted" };
    try {
      const res = await opts.getRun({ repo: opts.repo, run: opts.run });
      if (opts.signal?.aborted) return { status: "aborted" };
      const r = res?.run as { state?: unknown; backend?: { agentId?: unknown } | null } | undefined;
      if (typeof r?.state === "string") lastState = r.state;
      const agentId = typeof r?.backend?.agentId === "string" && r.backend.agentId ? r.backend.agentId : null;
      if (agentId) return { status: "ready", agentId };
      if (lastState && TERMINAL_RUN_STATES.has(lastState)) return { status: "ended", state: lastState };
    } catch {
      if (opts.signal?.aborted) return { status: "aborted" };
    }
    const remaining = deadline - now();
    if (remaining <= 0) return { status: "timeout", state: lastState };
    await sleep(Math.min(pollMs, remaining), opts.signal);
  }
}
