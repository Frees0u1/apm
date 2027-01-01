// The launcher backend contract, as types. The engine core never imports Paseo: a backend is an object with these
// members. Paseo (backends/paseo.mjs) is the only backend implemented. The in-memory fake (backends/memory.mjs) stands in
// for it in tests. Any other backend (a detached CLI process, a subagent inside another host) implements this contract
// and nothing else: the engine does not change for it. test/backend-conformance.test.mjs runs the rules that types
// cannot say against every backend; a new backend must pass it.

/** The status of an agent in a view. */
export type AgentStatus = "initializing" | "running" | "idle" | "error" | "closed";

/** The handle of one agent. `cwd`: the agent's worktree, where the engine reads the outbox. */
export interface BackendHandle {
  kind: string;
  agentId: string;
  workspaceId?: string | null;
  cwd?: string | null;
  /** The hash of the provider's session id, or absent. */
  sessionKey?: string | null;
  /** True for a session that APM did not start. `archive` refuses it with the code `EXTERNAL`. */
  external?: boolean;
}

/** A role's project: its own checkout is attached to it as a workspace. */
export interface BackendProject {
  name: string;
  root: string;
}

export interface WorktreeSpec {
  mode: string;
  /** `mode: "existing"`: a folder that already holds the branch. Start there and request no checkout. */
  path?: string;
  [key: string]: unknown;
}

/** The provider create options that `preConfine` returns (Paseo `providerOptions`), or null. */
export type LaunchOptions = Record<string, unknown> | null | undefined;

/** One MCP server that a session gets (the Paseo `McpServerConfig` shape). A stdio entry starts a command. An http or
 * sse entry names a URL. `env` and `headers` values are secrets. */
export type McpServerConfig =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

/** One MCP tool that the provider never asks about (an exact `allow mcp <server>/<tool>` rule). */
export interface PreapprovedTool {
  kind: "mcp";
  server: string;
  tool: string;
}

export interface CreateSpec {
  run: string;
  title: string;
  workspaceTitle?: string;
  /** The folder to start in. */
  cwd: string;
  worktree?: WorktreeSpec;
  /** The worktree key: one workspace per key. */
  worktreeKey?: string;
  provider: string;
  model: string;
  thinking?: string;
  mode?: string;
  prompt: string;
  attachments?: unknown[];
  outputSchema?: unknown;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  /** The run id. A retried `create` with the same key returns the same agent, so the same handle. */
  idempotencyKey: string;
  /** The repository's agents project. A role's own checkout (planner, reviewer, verifier) is attached to it as a
   * workspace. The implementer's new or existing worktree is made in it. The backend never registers the checkout as a
   * project of its own. */
  project?: BackendProject;
  /** Set for the supervisor: `cwd` (the repository root) is attached as a directory workspace of the project that
   * already has it as its root, never one made here. */
  primaryProject?: boolean;
  /** The backend MUST call this with the agent's worktree directory BEFORE the agent starts. A backend that makes the
   * worktree calls it with the directory it just created. A backend that does not calls it with `spec.cwd`. The callback
   * writes the role's confinement settings, so the first turn is already confined. It returns the provider's create
   * options (Paseo `providerOptions`), or null, which the backend passes to the agent it creates. */
  preConfine?: (directory: string | null) => LaunchOptions | Promise<LaunchOptions>;
  /** The MCP servers for this session, by server name. Absent when the session gets none. The map holds SECRET values
   * (`env` and `headers`): a backend must not log or store them. The engine redacts them from a create error it throws
   * (`redactedError`). A backend must either apply the map to the agent it creates or refuse the create with a clear
   * error. It must not drop the map without a sign. */
  mcpServers?: Record<string, McpServerConfig>;
  /** The exact MCP tools that the provider never asks about. An empty list or an absent field means none. A backend
   * must either apply the list or refuse the create with a clear error. */
  preapproved?: PreapprovedTool[];
  [key: string]: unknown;
}

/** The failure of the newest turn. `turnId` names the turn that failed. */
export interface LastFailure {
  error: string;
  turnId?: string | null;
  provider?: string | null;
  code?: string | null;
  diagnostic?: string | null;
}

/** An agent as `list()` and `status()` return it. */
export interface AgentView {
  handle: BackendHandle;
  labels: Record<string, string>;
  metadata?: Record<string, unknown>;
  title?: string | null;
  provider?: string | null;
  model?: string | null;
  status: AgentStatus;
  pendingPermissions: number;
  /** The pending permission requests. */
  requests: Array<{ id: string; [key: string]: unknown }>;
  archived: boolean;
  modeId?: string | null;
  sessionKey?: string | null;
  updatedAt?: string | null;
  activeTurn?: unknown;
  lastError?: string | null;
  lastFailure: LastFailure | null;
  [key: string]: unknown;
}

/** The final assistant turn, the first report source. */
export interface LastTurn {
  /** Null when no entry of the turn carries an id. */
  id?: string | null;
  text: string;
  error?: string;
  /** Error timestamp when the turn also has assistant text. */
  errorAt?: string | null;
  /** Timestamp of the last assistant entry or, for an error-only turn, the error. */
  at: string | null;
}

export interface SkillsLoaded {
  skills: Array<{ name: string; via: string; at: string }>;
  truncated: boolean;
}

export interface PermissionResponse {
  behavior: "allow" | "deny";
  message?: string;
}

export interface WorkspaceInfo {
  id: string;
  directory: string;
  projectId: string;
}

/** The backend. Members after `archive` are optional: the engine finds them with `typeof`, so a backend that lacks one
 * skips that step. */
export interface Backend {
  /** "paseo" | "memory" | the name of another backend. */
  kind: string;
  create(spec: CreateSpec): BackendHandle | Promise<BackendHandle>;
  /** Every agent that carries `labels`, archived ones included. With `runs` (the reconcile), only those runs' agents.
   * It THROWS when it cannot read the full list. It never returns a cut-off list: a run missing from a short list would
   * be marked lost. */
  list(opts?: { labels?: Record<string, string>; runs?: Array<{ run: string; session?: { originRun?: string } }> | null }): AgentView[] | Promise<AgentView[]>;
  /** One agent in `list()`'s shape. Null when the backend has no such agent. Every other read error is thrown. */
  status(handle: BackendHandle): AgentView | null | Promise<AgentView | null>;
  lastTurn(handle: BackendHandle): LastTurn | null | Promise<LastTurn | null>;
  /** Continues the agent with a message (a re-ask for a report, supervisor briefs). `messageId` makes a retry safe. */
  send(handle: BackendHandle, text: string, opts?: { messageId?: string; [key: string]: unknown }): void | Promise<void>;
  /** Answers a pending permission request. */
  respondToPermission(handle: BackendHandle, requestId: string, response: PermissionResponse): void | Promise<void>;
  /** Archives the agent (after published; never autoArchive). It REFUSES a handle with `external: true`: it throws an
   * error with the code `EXTERNAL` and archives nothing. */
  archive(handle: BackendHandle): void | Promise<void>;

  /** The skills the run loaded since `since`, or null when the provider's skill-load format is unsupported or
   * unobservable. */
  skillsLoaded?(handle: BackendHandle, opts?: { since?: string | null; skillsDirs?: string[]; provider?: string | null }): SkillsLoaded | null | Promise<SkillsLoaded | null>;
  /** Stops a running agent's turn. The cleanup of a finished issue cancels a running or initializing agent before it
   * archives it. */
  cancel?(handle: BackendHandle): void | Promise<void>;
  /** Archives a workspace (Paseo keeps a worktree with uncommitted changes). */
  archiveWorkspace?(id: string): void | Promise<void>;
  /** Every workspace. It fails rather than return a cut-off list. With `listProjects`, `deleteProject` and
   * `archiveWorkspace` it lets the cleanup of issue N find and remove what lies inside N's paths. */
  listWorkspaces?(): WorkspaceInfo[] | Promise<WorkspaceInfo[]>;
  listProjects?(): Array<{ id: string; path: string }> | Promise<Array<{ id: string; path: string }>>;
  /** The id of the project backed by directory `root`, made (and named) when it does not exist. A spec with `project`
   * needs it: `create` refuses one without it. */
  ensureProject?(project: BackendProject): string | Promise<string>;
  /** Deletes a project and its workspaces. Only called after the git worktree at the project's path is removed or
   * gone. */
  deleteProject?(projectId: string): void | Promise<void>;
  /** A handoff attachment that carries the agent's conversation for a replacement agent, or null when unavailable. */
  forkContext?(handle: BackendHandle): unknown | Promise<unknown>;
  /** The backend's mode id for an APM permission mode on a provider target (compared with an agent's `modeId`), or null
   * when the provider has none. */
  sessionModeId?(target: unknown, mode: string | undefined): string | null | Promise<string | null>;
  /** Switches a live agent's permission mode and returns its view, or null when it cannot. The engine switches a bound
   * implementer whose role policy changed, instead of replacing it; never into a bypass mode. */
  setMode?(handle: BackendHandle, modeId: string): AgentView | null | Promise<AgentView | null>;
  /** Sets the agent's name and its workspace's name. Best effort: a failure only costs the name. */
  rename?(handle: BackendHandle, names: { title?: string; workspaceTitle?: string }): void | Promise<void>;
  /** Unsubscribes every live timeline subscription and clears the backend's in-memory caches. Idempotent: a second call
   * does nothing. Callers run it before they close the backend connection. */
  dispose?(): void;
  /** True when a retried message is already visible in the backend's timeline. */
  hasMessage?(handle: BackendHandle, id: string): boolean | Promise<boolean>;
  /** Reloads the existing agent session. */
  reload?(handle: BackendHandle): AgentView | null | Promise<AgentView | null>;
  restartProvider?(provider: string): void | Promise<void>;
  /** The provider usage report. */
  usage?(opts?: Record<string, unknown>): unknown | Promise<unknown>;
}

export declare const BACKEND_METHODS: readonly ["create", "list", "status", "lastTurn", "send", "respondToPermission", "archive"];
export declare function assertBackend<T extends Partial<Backend>>(b: T): T & Backend;

export declare const RUN_TITLE_MAX: number;
export declare const SUPERVISOR_KEY: string;
export declare const SUPERVISOR_WORKSPACE_TITLE: string;
export declare function runLabels(run: { repo?: string; role: string; run: string; ref?: { issue?: number; pr?: number } }): Record<string, string>;
export declare function runTitle(run: Record<string, unknown>, title?: string): string;
export declare function withPr<T extends { ref?: { pr?: number } }>(run: T, pr: number | null | undefined): T;
export declare function workspaceTitle(run: Record<string, unknown>, title?: string): string;
export declare function stateFromAgent(agent: Partial<AgentView> | null | undefined): "lost" | "ended" | "waiting" | "running" | null;
