// What the CLI's kit guard (workflow/lib/kit-intact.mjs) exits with when the package is being reinstalled, and what
// the engine host (server/engine-host.ts) looks for to retry with the bundled copy. Pure: shared/ loads anywhere.
export const INSTALL_IN_PROGRESS_EXIT = 75; // EX_TEMPFAIL
export const INSTALL_IN_PROGRESS_MARKER = "apm-flow: install in progress";
