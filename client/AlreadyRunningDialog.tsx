import { useRpc } from "@getpaseo/plugin/client";
import { useContext, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { activeImplementerRun, runGet } from "../shared/contracts";
import { Btn, Sheet, useUi } from "./kit";
import { OpenRunsContext, RepoEnginesContext } from "./RepoEngines";
import { alreadyRunningDescription, waitForRunAgent, type AlreadyRunningTarget } from "./startWorkFlow";
import { space, type } from "./tokens";

// Shown when "Start now" finds an implementer run is already active for the issue.
// Offers to jump directly to its Paseo conversation, waiting briefly if the run is still queued or starting.
export function AlreadyRunningDialog({ target, openAgent, onClose }: {
  target: AlreadyRunningTarget | null; openAgent?: (agentId: string) => void; onClose(): void;
}) {
  const { c } = useUi();
  const openRuns = useContext(OpenRunsContext);
  const engine = useContext(RepoEnginesContext).get(target?.repo.toLowerCase() ?? "") ?? null;
  const getRun = useRpc(runGet);
  const liveRun = target
    ? (target.run ? engine?.runs?.find((r) => r.run === target.run) : null) ?? activeImplementerRun(engine?.runs, target.issue)
    : null;
  const resolvedRun = liveRun?.run ?? target?.run ?? null;
  const resolvedState = liveRun?.state ?? target?.state ?? null;
  const resolvedAgentId = liveRun?.agentId ?? target?.agentId ?? null;
  const [waiting, setWaiting] = useState(false);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const targetKey = target ? `${target.repo}\0${target.issue}\0${target.run ?? ""}` : null;

  // A new target starts clean (adjusted during render).
  const [seenTarget, setSeenTarget] = useState(targetKey);
  if (seenTarget !== targetKey) {
    setSeenTarget(targetKey);
    setWaiting(false);
    setFallbackNote(null);
  }
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [targetKey]);

  useEffect(() => {
    if (!target || !waiting || !resolvedAgentId) return;
    abortRef.current?.abort();
    abortRef.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reacts to the engine snapshot delivering the agent id: waiting must clear in the same pass that navigates away
    setWaiting(false);
    onClose();
    if (openAgent) openAgent(resolvedAgentId);
    else openRuns(target.repo, resolvedRun ?? undefined);
  }, [target, waiting, resolvedAgentId, resolvedRun, openAgent, openRuns, onClose]);

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setWaiting(false);
    onClose();
  };

  const openInApm = () => {
    if (!target) return;
    cancel();
    openRuns(target.repo, resolvedRun ?? undefined);
  };

  const confirm = () => {
    if (!target || waiting) return;
    if (resolvedAgentId) {
      cancel();
      if (openAgent) openAgent(resolvedAgentId);
      else openRuns(target.repo, resolvedRun ?? undefined);
      return;
    }
    if (!resolvedRun || !openAgent) {
      openInApm();
      return;
    }
    setWaiting(true);
    setFallbackNote(null);
    const ctl = new AbortController();
    abortRef.current = ctl;
    void waitForRunAgent({
      repo: target.repo,
      run: resolvedRun,
      initialState: resolvedState,
      getRun,
      signal: ctl.signal,
    }).then((res) => {
      if (ctl.signal.aborted || res.status === "aborted") return;
      abortRef.current = null;
      setWaiting(false);
      if (res.status === "ready") {
        onClose();
        openAgent(res.agentId);
      } else if (res.status === "ended") {
        setFallbackNote(`Run ${resolvedRun} ended (${res.state}) before creating an agent conversation.`);
      } else {
        setFallbackNote(
          `The agent conversation isn't ready yet${res.state ? ` (still ${res.state})` : ""}. Open the run in Agents › Lite to check its progress.`,
        );
      }
    });
  };

  return (
    <Sheet title="Implementer already running" open={!!target} onOpenChange={(o) => { if (!o) cancel(); }} contentContainerStyle={{ gap: space[4] }}>
      {target ? (
        <>
          <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, color: c.foreground }}>
            {alreadyRunningDescription(target.issue, resolvedState, resolvedRun)}
          </Text>
          {waiting ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              <ActivityIndicator size="small" color={c.foregroundMuted} />
              <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Waiting for agent conversation…</Text>
            </View>
          ) : null}
          {fallbackNote ? (
            <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{fallbackNote}</Text>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
            <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={cancel} />
            {fallbackNote ? (
              <Btn kind="primary" label="Open run" a11y={`Open run ${resolvedRun ?? ""} in Agents Lite`} onPress={openInApm} />
            ) : (
              <Btn kind="primary" label={waiting ? "Opening…" : "Open agent"} a11y={`Open agent for #${target.issue}`} disabled={waiting} onPress={confirm} />
            )}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}
