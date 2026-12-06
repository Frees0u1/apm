// Config v2 (docs/architecture-v2/04-config-and-runtime-state.md): one entry point for the CLI, the engine and the
// board's server. The schema itself is shared/config-schema.mjs.
export * from "../../../shared/config-schema.mjs";
export * from "./paths.mjs";
export * from "./store.mjs";
export * from "./resolve.mjs";
export * from "./runtime.mjs";
export * from "./postmerge.mjs";
export * from "./migrate.mjs";
