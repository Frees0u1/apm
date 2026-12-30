export function xdgConfigBase(env?: Record<string, string | undefined>): string;
export function xdgStateBase(env?: Record<string, string | undefined>): string;
export function configHome(env?: Record<string, string | undefined>): string;
export function registryPath(env?: Record<string, string | undefined>): string;
export function preferencesPath(env?: Record<string, string | undefined>): string;
export function settingsPath(env?: Record<string, string | undefined>): string;
export function machineProfilesDir(env?: Record<string, string | undefined>): string;
export function stateBase(env?: Record<string, string | undefined>): string;
export function stateDirOf(slug: string, env?: Record<string, string | undefined>): string;
