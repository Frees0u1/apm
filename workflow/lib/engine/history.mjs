// The line history fold lives in shared/line-history.mjs, so the board server folds the same projection in its own process
// (docs/design.md section 10.12.2). The engine and its tests keep this import path.
export { STATIONS, lineAt, lineBrief, lineEvents, projectionSource } from "../../../shared/line-history.mjs";
