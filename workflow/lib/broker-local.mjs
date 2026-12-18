// What the broker's "local command" test (broker.mjs `isLocal`) refuses, and the provider-CLI-in-code scan.

// A local command: one the broker cannot classify, run by a writer (implementer, setup) inside its own worktree,
// such as `python3 - <<'EOF'`, `node .apm/tmp/fix.mjs`, `sed -i`, `cp a b` or `cat >> file <<'EOF'`. It is local when it is
// none of the programs below (network, privilege, installers, system control, shells and wrappers that hide another
// command, and the tools other rules judge).
export const NOT_LOCAL = /^(?:sudo|su|doas|ssh|scp|sftp|rsync|curl|wget|nc|ncat|telnet|ftp|open|osascript|launchctl|systemctl|kill|pkill|killall|shutdown|reboot|brew|apt|apt-get|yum|dnf|port|pip|pip3|pipx|uv|gem|cargo|go|npm|npx|pnpm|yarn|bun|bunx|deno|docker|podman|kubectl|git|gh|apm-flow|paseo|security|defaults|crontab|chsh|chmod|chown|dd|mkfs|diskutil|sh|bash|zsh|fish|eval|exec|env|command|nohup|time|timeout|nice|stdbuf|xargs|source|\.|claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)$/;
// A provider CLI started from inside code (`os.system('claude -p ...')`, `spawn("codex", ["exec", ...])`): the name, in
// quotes or after a separator, followed by an option or a run verb.
export const SPAWN_IN_CODE = /(?:^|[\s;&|(`'"[,])(?:\S*\/)?(?:claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)['"]?(?:\s*,\s*\[?\s*['"])?\s*(?:-{1,2}[a-z]|exec\b|run\b|chat\b|agent\b)/;
