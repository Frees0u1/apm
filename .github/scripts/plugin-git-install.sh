#!/usr/bin/env bash
# Verifies the board installs from a Git source and reaches "running", the way a maintainer installs a
# release: `paseo plugin install git:<owner>/apm --ref v<version>`. Paseo clones the revision, runs the
# paseo-plugin.json "build" command, bundles and starts the board. CI runs this on every pull request and on
# main; the Release workflow runs it before tagging. Nothing outside a temporary directory is touched: the
# Paseo CLI lives in a temporary npm prefix and the daemon gets a temporary home on its own port, so a
# developer's own daemon (~/.paseo) is never involved.
#
#   APM_PLUGIN_REF     Git revision to install (commit, tag or branch); required
#   APM_PLUGIN_SOURCE  Paseo Git source (default: git:<owner>/<repo>, from GITHUB_REPOSITORY)
#   PASEO_VERSION      Paseo to test with (default: the minimum in paseo-plugin.json "requirements")
#   PASEO_CHECK_PORT   port for the throwaway daemon (default 6799)
set -euo pipefail

ref=${APM_PLUGIN_REF:-}
if [[ -z "$ref" ]]; then
  echo "::error::APM_PLUGIN_REF is required: the commit or tag to install"
  exit 1
fi
source=${APM_PLUGIN_SOURCE:-"git:${GITHUB_REPOSITORY:-Frees0u1/apm}"}
version=${PASEO_VERSION:-$(node -p 'require("./paseo-plugin.json").requirements.paseo.replace(/^>=\s*/, "")')}
port=${PASEO_CHECK_PORT:-6799}
tmp=$(mktemp -d)
home="$tmp/home"
unset PASEO_HOME PASEO_HOST PASEO_PASSWORD

cleanup() {
  "$tmp/cli/node_modules/.bin/paseo" daemon stop --home "$home" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

echo "Paseo $version: installing $source at $ref"
npm install --prefix "$tmp/cli" --no-audit --no-fund --loglevel=error "@getpaseo/cli@$version" >/dev/null
paseo="$tmp/cli/node_modules/.bin/paseo"

mkdir -p "$home"
printf '{"daemon":{"listen":"127.0.0.1:%s","relay":{"enabled":false}},"pluginsEnabled":true}\n' "$port" > "$home/config.json"
if ! "$paseo" daemon start --home "$home" --timeout 180; then
  cat "$home/daemon.log" 2>/dev/null || true
  exit 1
fi

"$paseo" plugin install "$source" --ref "$ref" --home "$home"

is_running() {
  node -e '
    let data;
    try { data = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    const list = Array.isArray(data) ? data : (Array.isArray(data?.plugins) ? data.plugins : [data]);
    process.exit(list.some((p) => p && p.id === "apm" && p.status === "running") ? 0 : 1);
  ' "$1"
}

# The board starts after the install returns; give it a moment to report running.
state=""
running=0
for _ in $(seq 1 30); do
  state=$("$paseo" plugin ls --json --home "$home" || true)
  if is_running "$state"; then
    running=1
    break
  fi
  sleep 1
done
if [[ "$running" -ne 1 ]]; then
  echo "::error::The board did not reach 'running' from a Git install of $source at $ref:"
  printf '%s\n' "$state"
  "$paseo" plugin logs apm --home "$home" || true
  exit 1
fi
echo "Git-source install works: apm running at $ref"
