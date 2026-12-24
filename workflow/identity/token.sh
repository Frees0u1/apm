# Sourced by the gh and git identity wrappers. Sets GH_TOKEN to the GitHub App token of the checkout in the current
# directory, or leaves it unset when this repository does not use the App. Needs $kit (the kit root) and $what (the
# command, for the error text). $apm_git is the real git when the caller knows it. Fail closed: when the token cannot be minted, stop; never run with the person's own login.
#
# Quick path: `apm-flow identity token --optional` writes its answer for this checkout to a file (workflow/lib/identity.mjs,
# writeQuickToken): line 1 is the time until which it is good (seconds since 1970, at most 10 minutes), line 2 the
# token, line 3 the checkout path (two paths can have one file name: the file of another checkout is not used). While it is good, no Node process starts. APM_IDENTITY=human keeps this script's own git call off the wrapper.
apm_tok=
apm_root=$(APM_IDENTITY=human "${apm_git:-git}" rev-parse --show-toplevel 2>/dev/null) || apm_root=
if [ -n "$apm_root" ]; then
  apm_quick="${XDG_CACHE_HOME:-$HOME/.cache}/apm/app/quick/$(printf '%s' "$apm_root" | LC_ALL=C tr -c 'A-Za-z0-9' '-')"
  if [ -r "$apm_quick" ]; then
    { IFS= read -r apm_until && IFS= read -r apm_line && IFS= read -r apm_at; } < "$apm_quick" || apm_until=
    [ "$apm_at" = "$apm_root" ] || apm_until=
    case "$apm_until" in
      ''|*[!0-9]*) ;;
      *) [ "$apm_until" -gt "$(date +%s)" ] && apm_tok=$apm_line ;;
    esac
  fi
fi
if [ -z "$apm_tok" ]; then
  # APM_IDENTITY=human: apm-flow itself runs git/gh, which must not re-enter the wrappers.
  apm_tok=$(APM_IDENTITY=human APM_IDENTITY_FORCED=$APM_IDENTITY node "$kit/bin/apm-flow.mjs" identity token --optional) || { echo "apm-flow: $what not run: no GitHub App token (see apm-flow's message above, if any)" >&2; exit 1; }
fi
if [ -n "$apm_tok" ]; then
  GH_TOKEN=$apm_tok
  export GH_TOKEN
elif [ "$APM_IDENTITY" = "app" ]; then
  echo "apm-flow: $what not run: APM_IDENTITY=app but no GitHub App token was minted" >&2
  exit 1
fi
