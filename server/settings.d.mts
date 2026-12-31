export function parseSettings(env?: Record<string, string | undefined>): {
  raw: Record<string, unknown> | null;
  file: string;
  error: string | null;
};

export function editSettings(
  changes: Record<string, unknown>,
  opts?: { repo?: string; env?: Record<string, string | undefined>; check?: (raw: Record<string, unknown>, old: Record<string, unknown>) => string[]; locked?: boolean },
): { file: string; changes: Record<string, unknown>; written: boolean };

export function selectMachineProfile(
  env: Record<string, string | undefined> | undefined,
  repo: string | null,
  name: string,
  check?: (raw: Record<string, unknown>, old: Record<string, unknown>) => string[],
): { file: string; changes: Record<string, unknown>; written: boolean };
