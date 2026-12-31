// Board server helper for `apm.work.handoff` (issue-level handoff for queued implementers).
// Maps already-started and no-longer-waiting refusals (`NOT_STUCK`) into a non-mutating refresh result
// while letting real errors (`PAUSED`, `NO_TARGET`, etc.) propagate.
export type WorkHandoffResult = {
  ok: true;
  moved: boolean;
  message: string;
  msg?: { key: "kit.server.handoff.already-started" | "kit.server.handoff.not-waiting"; vars: { issue: number } };
};

// Why `work handback` refused: its `refused:`, `state:` and `missing:` lines (the CLI prints them to stderr), else the error's own message.
export function refusalOf(e: unknown): string {
  const stderr = String((e as { stderr?: string })?.stderr ?? "");
  const reasons = stderr.split("\n").map((l) => l.match(/^(?:refused|state|missing): (.+)$/)?.[1]).filter(Boolean);
  return reasons.length ? reasons.join("; ") : String((e as Error)?.message ?? e);
}

export async function runWorkHandoff(issue: number, exec: () => Promise<string>, onAfter: () => void): Promise<WorkHandoffResult> {
  try {
    const out = await exec();
    return { ok: true, moved: true, message: out.trim().split("\n").at(-1) ?? "" };
  } catch (e) {
    const text = [String((e as { stderr?: string })?.stderr ?? ""), String((e as Error)?.message ?? e)].join("\n");
    const alreadyStarted = /a turn is running|already has an active implementer turn/i.test(text);
    const notWaiting = alreadyStarted
      || (e as { code?: string })?.code === "NOT_STUCK"
      || /which can take work; nothing to hand off|but nothing waits on it:|no issue or queued job of #\d+ is stuck/i.test(text);
    if (notWaiting) {
      return alreadyStarted
        ? { ok: true, moved: false, message: `Implementer for #${issue} already started. Board refreshed.`, msg: { key: "kit.server.handoff.already-started", vars: { issue } } }
        : { ok: true, moved: false, message: `#${issue} is no longer waiting for handoff. Board refreshed.`, msg: { key: "kit.server.handoff.not-waiting", vars: { issue } } };
    }
    throw e;
  } finally {
    onAfter();
  }
}
