// Types for config-schema.mjs, so the board's TypeScript (server/, client/) can import the one config schema.
export type Scope = "repo" | "policy" | "any";
export type Home = "repo" | "settings" | "profile";
export interface SchemaNode {
  t: "string" | "boolean" | "integer" | "number" | "enum" | "list" | "object" | "map" | "any" | "union" | "null";
  scope?: Scope;
  home?: Home;
  default?: unknown;
  doc?: string;
  min?: number;
  max?: number;
  exclusiveMin?: boolean;
  pattern?: string;
  noControl?: boolean;
  values?: unknown[];
  items?: SchemaNode;
  fields?: Record<string, SchemaNode>;
  open?: boolean;
  required?: string[];
  keys?: string[];
  keyPattern?: string;
  additive?: boolean;
  prepend?: boolean;
  variants?: SchemaNode[];
}
export interface Checked {
  errors: string[];
  warnings: string[];
}
export interface StoppedRun {
  run: string;
  role: string;
  phase?: string | null;
  issue?: number | null;
  pr?: number | null;
  attempt?: number;
  provider?: string | null;
  agentId?: string | null;
  backendKind?: string | null;
}
export interface RuntimeEntry {
  id: string;
  kind: "override" | "pause" | "hold" | "defer" | "rule" | "unattended-allow";
  at: string;
  by: string;
  reason?: string;
  until?: string | { labelled: string } | null;
  scope?: unknown;
  key?: string;
  value?: unknown;
  provider?: string;
  drain?: boolean;
  noNew?: boolean;
  autoResumeOnQuota?: boolean;
  quotaArmed?: boolean;
  quotaTargets?: string[];
  hard?: boolean;
  stopped?: StoppedRun[];
  run?: string;
  role?: string;
  issue?: number;
  pr?: number;
  text?: string;
}
export interface Grant {
  id: string;
  role: string;
  pattern: string;
  by: string;
  at: string;
  reason?: string;
  provider?: string;
}

export const KNOWN_PROVIDERS: string[];
export const DISPATCH_ROLES: string[];
export const MCP_SERVER_TYPES: string[];
export const MCP_DEFAULT_ROLES: string[];
export const MCP_OVERRIDE_MESSAGE: string;
export function isMcpKey(key: string | string[]): boolean;
export function mcpServerErrors(servers: unknown): string[];
export const MODEL_ROLES: string[];
export const EFFORT_LEVELS: string[];
export const PERMISSION_MODES: string[];
export const SCHEDULE_JOBS: string[];
export const LABEL_GROUPS: string[];
export const MANUAL_LABEL: "Manual";
export const MANUAL_LABEL_DEF: { name: "Manual"; group: "mode"; color: string; description: string };
export const EPIC_LABEL: "Epic";
export const EPIC_LABEL_DEF: { name: "Epic"; group: "mode"; color: string; description: string };
export const RUNTIME_KINDS: RuntimeEntry["kind"][];
export const POLICY_NAMES: string[];
export const CAPABILITY_NAMES: string[];
export const DEFAULT_RESERVED_LOOPBACK_PORTS: number[];
export function reservedLoopbackPorts(env?: Record<string, string | undefined>): number[];
export const DEFAULT_DOMAINS: { name: string; paths: string[]; focus: string }[];
export const SCHEMA: SchemaNode;
export const STOPPED_RUN: SchemaNode;
export const RUNTIME_ENTRY: SchemaNode;
export const RUNTIME_REQUIRED: Record<string, string[]>;
export const GRANT: SchemaNode;
export function splitKey(key: string | string[]): string[];
export const STALE_KEYS: Record<string, string>;
export const RETIRED_KEYS: Record<string, string>;
export const RENAMED_KEYS: Record<string, string>;
export const GUIDANCE_MAX_LENGTH: number;
export function guidanceErrors(value: unknown): string[];
export function applyRenamedKeys<T>(raw: T): { raw: T; warnings: string[]; found: string[] };
export function notAKey(key: string, hint?: string): string;
export function writableKey(key: string | string[], removal: boolean): boolean;
export function joinKey(parts: string[]): string;
export function isBelow(child: string | string[], parent: string | string[]): boolean;
export function nodeAt(key: string | string[], root?: SchemaNode): (SchemaNode & { scope?: Scope; home?: Home }) | null;
export function scopeOf(key: string | string[]): Scope;
export const HOMES: Home[];
export const HOME_FILES: Record<Home, { file: string; writer: string }>;
export function homeOf(key: string | string[]): Home | undefined;
export const REPO_SETTINGS_KEYS: string[];
export const SETTINGS_PROFILES: SchemaNode;
export const SETTINGS_REPOS: SchemaNode;
export function misplacedByHome(value: unknown, home: Home, n?: SchemaNode, at?: string[], inherited?: Home): string[];
export function validateHomeFile(raw: unknown, opts: { home: Home; label: string }): Checked;
export function kitDefaults(n?: SchemaNode): Record<string, unknown>;
export function suggest(word: string, candidates: string[]): string | null;
export function validateValue(value: unknown, n?: SchemaNode, at?: string[]): Checked;
export function misplacedKeys(value: unknown, allowed: Scope[], n?: SchemaNode, at?: string[], inherited?: Scope): string[];
export function coherence(config: unknown, env?: Record<string, string | undefined>): string[];
export function toJsonSchema(n?: SchemaNode, top?: boolean): Record<string, unknown>;
export function validateRuntimeEntry(e: unknown): string[];
