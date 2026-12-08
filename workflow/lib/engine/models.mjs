// APM provider, model and effort words -> Paseo provider, model and thinking ids (02 section 2.5, spike S4).
// People keep APM's words (tiers, efforts); the run record stores both. `apm-flow doctor` checking this table against
// `paseo provider models --json` is W2/W4 work.
import { EFFORT_LEVELS } from "../protocol.mjs";
import { parseTarget } from "../providers.mjs";

export const PASEO_PROVIDER = { claude: "claude", codex: "codex", agy: "antigravity", codebuddy: "codebuddy-code", muse: "muse" };
// Claude aliases Paseo does not list (it lists `opus`, but not `haiku` or `sonnet`): resolved to full ids.
const CLAUDE_ALIASES = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
const SUFFIX = new RegExp(`^(.*)-(${EFFORT_LEVELS.join("|")})$`, "i");
// Antigravity's Claude models stop at high.
const AGY_CLAUDE_MAX = "high";

// { provider, model, thinking, notes[] } in Paseo terms. model "" means the provider's default; thinking null means
// the model's default.
export function toPaseo(target, model = "", effort = "") {
  const base = parseTarget(target).provider;
  const notes = [];
  const provider = PASEO_PROVIDER[base] ?? base;
  let m = String(model || "");
  let thinking = effort || null;
  if (base === "claude") {
    if (CLAUDE_ALIASES[m]) m = CLAUDE_ALIASES[m];
  } else if (base === "agy") {
    // Antigravity encodes effort in the model name; Paseo splits it into model plus thinking.
    const s = SUFFIX.exec(m);
    if (s) {
      m = s[1];
      thinking = s[2].toLowerCase();
    }
    if (/^claude-/.test(m) && thinking && EFFORT_LEVELS.indexOf(thinking) > EFFORT_LEVELS.indexOf(AGY_CLAUDE_MAX)) {
      notes.push(`${m} on antigravity stops at thinking ${AGY_CLAUDE_MAX} (asked ${thinking})`);
      thinking = AGY_CLAUDE_MAX;
    }
  } else if (base === "codebuddy") {
    // CodeBuddy offers only `enabled` and `high` through Paseo.
    if (thinking) {
      const mapped = ["high", "xhigh", "max"].includes(thinking) ? "high" : "enabled";
      if (mapped !== thinking) notes.push(`codebuddy effort ${thinking} runs as thinking ${mapped}`);
      thinking = mapped;
    }
  } else if (base === "muse") {
    // Muse models offer no thinking option through Paseo; effort only applies to headless `muse exec`.
    if (thinking) {
      notes.push(`muse effort ${thinking} runs as the model's default thinking`);
      thinking = null;
    }
  }
  return { provider, model: m, thinking, notes };
}
