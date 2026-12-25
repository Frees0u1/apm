// The render function a shared helper takes to put its `kit.*` text in the board language. The client passes `t.message`
// from `useT()`. The default renders English from the catalog, so a caller with no language (a test) gets English text.
import { renderMessage, type EngineMessage } from "./render.mjs";

export type { EngineMessage };
export type Tr = (msg: EngineMessage, fallback: string) => string;

export const english: Tr = (msg, fallback) => renderMessage("en", msg, fallback);
