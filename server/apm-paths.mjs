// The one place that computes APM's config and state directories, for the kit (workflow/lib) and the board (server).
//   config home:  ${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}
//   state base:   ${XDG_STATE_HOME:-~/.local/state}/apm
// A relative XDG_CONFIG_HOME or XDG_STATE_HOME resolves against the current directory. It is not ignored, which differs from the XDG
// spec: the broker approves `XDG_STATE_HOME=.apm/tmp/...` as scratch data only because apm-flow then writes there.
import os from "node:os";
import path from "node:path";

const homeOf = (env) => env.HOME || os.homedir();

export function xdgConfigBase(env = process.env) {
  return path.resolve(env.XDG_CONFIG_HOME || path.join(homeOf(env), ".config"));
}

export function xdgStateBase(env = process.env) {
  return path.resolve(env.XDG_STATE_HOME || path.join(homeOf(env), ".local", "state"));
}

export function configHome(env = process.env) {
  if (env.APM_CONFIG_HOME) return path.resolve(env.APM_CONFIG_HOME);
  return path.join(xdgConfigBase(env), "apm");
}

export function registryPath(env = process.env) {
  return path.join(configHome(env), "repositories.json");
}

// The board's host preferences (the language of its reports), shared by every repository on this machine.
export function preferencesPath(env = process.env) {
  return path.join(configHome(env), "preferences.json");
}

// The machine settings (settings.yml) and the machine profiles of the planned layout (P1).
export function settingsPath(env = process.env) {
  return path.join(configHome(env), "settings.yml");
}
export function machineProfilesDir(env = process.env) {
  return path.join(configHome(env), "profiles");
}

export function stateBase(env = process.env) {
  return path.join(xdgStateBase(env), "apm");
}

// The empty working folder of the machine discussion sessions: no repository checkout, shared by every machine decision.
export function discussionHomeDir(env = process.env) {
  return path.join(stateBase(env), "discussions", "machine");
}

// owner/name -> <owner>-<name> inside the state base.
export function stateDirOf(slug, env = process.env) {
  return path.join(stateBase(env), String(slug).replace("/", "-"));
}
