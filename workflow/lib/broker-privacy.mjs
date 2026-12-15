// Tier 0 guard against direct `gh` writes that bypass the agent identity
// wrapper (and its publication privacy check) via an absolute executable path
// or a PATH / APM_IDENTITY environment override.
export function bypassesGithubPrivacyWrapper(unit, ghApiCap) {
  if (unit.kind !== "command") return false;
  if (unit.cap === "gh-write" && unit.words[0] !== "gh") return true;
  const envGhWrite = unit.words[0] === "gh" && (
    unit.words[1] === "api"
      ? ghApiCap(unit.words.join(" ")) === "gh-write"
      : /^(?:pr|issue)$/.test(unit.words[1] ?? "") &&
        /^(?:create|edit|comment|review|close|reopen|ready)$/.test(unit.words[2] ?? "")
  );
  return envGhWrite && Boolean(unit.envNames?.some((name) => name === "PATH" || name === "APM_IDENTITY"));
}
