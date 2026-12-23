// Stops an agent the engine no longer wants working. A handle marked `external: true` is a session APM did not create
// (the maintainer's own): a stop only cancels its running turn and never archives it. Every other handle is archived.
import { firstLine } from "../../../shared/helpers.mjs";

export const isExternal = (handle) => handle?.external === true;

// `run` (when the caller has one): a suspended run has no turn of APM's in the session, so what runs there is the
// maintainer's own work and an external session is left alone.
export async function stopAgent(backend, handle, run = null) {
  if (!isExternal(handle)) return backend.archive(handle);
  if (run?.state === "suspended") return;
  if (typeof backend.cancel === "function") await backend.cancel(handle);
}

// stopAgent for a run the engine cancels: a failure never blocks the cancel. Returns the run patch `{ note }`, with
// `archiveFailed: true` when the agent may still run (a planner run keeps covering its issue then, coveringPlanner).
export async function stopForCancel(backend, handle, run, note) {
  try {
    await stopAgent(backend, handle, run);
    return { note };
  } catch (e) {
    return { note: `${note} (archiving its agent failed: ${firstLine(e)})`, archiveFailed: true };
  }
}

// Whether an external session still lives: false only when the backend says it is archived or gone. A backend with no
// status, or a status that fails, counts as live (the cleanup waits rather than delete what a person may be using).
export async function externalLive(backend, handle) {
  if (typeof backend?.status !== "function") return true;
  try {
    const view = await backend.status(handle);
    return Boolean(view) && !view.archived;
  } catch {
    return true;
  }
}
