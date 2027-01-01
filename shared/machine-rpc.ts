// Machine-level feed schema and cross-repository machine write RPCs (re-exported by shared/contracts.ts).
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { decisionSchema, panelSchema, providerSchema, runtimeEntrySchema } from "./panel.ts";
import { wireMessageSchema } from "./wire-message.ts";

const machineHealthItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["plugin-drift", "host-throttle", "host-fseventsd", "stale-ticks", "slow-tick", "preflight", "engine-error"]),
  severity: z.enum(["error", "warn"]),
  actionable: z.boolean(),
  title: z.string(),
  detail: z.string(),
  fix: z.string().nullable(),
  command: z.string().nullable().optional().default(null),
  msg: wireMessageSchema.nullable().optional().default(null),
  repos: z.array(z.string()),
});

const machinePreflightItemSchema = z.object({
  id: z.string(),
  level: z.string(),
  detail: z.string(),
  fix: z.string().nullable(),
  command: z.string().nullable(),
  repos: z.array(z.string()),
});

const machineProviderSchema = providerSchema.extend({
  pauses: z.array(runtimeEntrySchema).default([]),
  repos: z.array(z.string()),
  pausedRepos: z.array(z.string()),
  allPaused: z.boolean(),
});

const machineDecisionSchema = z.object({
  key: z.string(),
  decision: decisionSchema,
  repos: z.array(z.object({ repo: z.string(), id: z.string() })),
  at: z.string(),
});

const machineEngineRepoSchema = z.object({
  repo: z.string(),
  checkout: z.string().nullable(),
  running: z.boolean(),
  lastTick: z.number().nullable(),
  error: z.string().nullable(),
  stale: z.boolean(),
  alerts: z.array(z.object({ kind: z.enum(["stale", "slow-tick"]), text: z.string(), msg: wireMessageSchema.optional() })),
});

export const machineFeedSchema = z.object({
  at: z.string(),
  hostname: z.string(),
  versions: z.object({
    pluginRunning: z.string().nullable(),
    pluginOnDisk: z.string().nullable(),
    cli: z.string().nullable(),
    pluginDrift: z.boolean(),
  }),
  profile: z.object({
    default: z.string().nullable(),
    profiles: z.array(z.string()),
    legacy: z.boolean(),
    byRepo: z.array(z.object({ repo: z.string(), profile: z.string().nullable(), overrides: z.number() })),
  }),
  engines: z.object({
    repos: z.array(machineEngineRepoSchema),
    summary: z.object({
      total: z.number(),
      running: z.number(),
      healthy: z.number(),
      stale: z.number(),
      error: z.number(),
      noCheckout: z.number(),
    }),
  }),
  health: z.object({
    hostThrottle: panelSchema.shape.hostThrottle.unwrap().nullable(),
    hostFseventsd: panelSchema.shape.hostFseventsd.unwrap().nullable(),
    staleRepos: z.array(z.string()),
    preflight: z.array(machinePreflightItemSchema),
    items: z.array(machineHealthItemSchema),
    rateLimit: z.object({ limit: z.number(), remaining: z.number(), resetAt: z.string().nullable().optional(), cost: z.number().nullable().optional(), identity: z.string().optional() }).nullable().optional().default(null),
    rateLimitBackoff: z.object({ attempts: z.number(), until: z.string(), at: z.string().optional() }).nullable().optional().default(null),
  }),
  providers: z.array(machineProviderSchema),
  pauses: z.array(runtimeEntrySchema).default([]),
  decisions: z.array(machineDecisionSchema),
  badgeCount: z.number(),
});
export type MachineFeed = z.infer<typeof machineFeedSchema>;

const repoErrorSchema = z.object({ repo: z.string(), error: z.string() });

export const machineDecide = defineRpc({
  name: "apm.machine.decide",
  input: z.object({
    key: z.string().min(1),
    option: z.string().min(1),
    note: z.string().optional(),
    pattern: z.string().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    matched: z.boolean(),
    settled: z.array(z.object({ repo: z.string(), id: z.string() })),
    paused: z.array(z.string()).optional(),
    errors: z.array(repoErrorSchema),
  }),
});

// A temporary discussion session for one machine decision card (docs/design.md 9.3.1). It runs in an empty state folder,
// not in a repository checkout. A second call for the same key reopens the same session.
export const machineDiscuss = defineRpc({
  name: "apm.machine.discuss",
  input: z.object({ key: z.string().min(1) }),
  output: z.object({ ok: z.literal(true), agentId: z.string() }),
});

export const machineProviderPause = defineRpc({
  name: "apm.machine.pause",
  input: z.object({
    provider: z.string().min(1),
    pause: z.boolean(),
    // The board's Auto / Off control. `off` pauses with no expiry and no automatic resume, `auto` removes the person's
    // pauses and keeps the engine's quota pauses. An older client sends only `pause`, which keeps its old meaning.
    mode: z.enum(["auto", "off"]).optional(),
    now: z.boolean().optional(),
    noNew: z.boolean().optional(),
    autoResumeOnQuota: z.boolean().optional(),
    reason: z.string().optional(),
    restartStopped: z.boolean().optional(),
    dropRuns: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    applied: z.array(z.string()),
    skipped: z.array(z.string()),
    errors: z.array(repoErrorSchema),
  }),
});

// The board's threshold edit on one provider card: writes quota.providers.<provider>.<field> at the top level of
// settings.yml. The client sends only the changed values. The server refuses values that are not whole numbers from 1 to 100.
export const machineQuotaSet = defineRpc({
  name: "apm.machine.quota.set",
  input: z.object({
    provider: z.string().min(1),
    pausePercent: z.number().optional(),
    weeklyAskPercent: z.number().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    message: z.string(),
  }),
});

export const machineProfileUse = defineRpc({
  name: "apm.machine.profile.use",
  input: z.object({
    name: z.string().min(1),
    drain: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    message: z.string(),
    applied: z.array(z.string()),
    errors: z.array(repoErrorSchema),
  }),
});
