// New request (docs/design.md section 6): the drafting agent, filing, follow-up changes from the agent's chat, the
// reconcile and the Requests list. Everything runs in the board's server, not on the phone. The pure parts live in
// shared/request.ts; the work is split by concern: server/intake-context.ts (shared state), intake-agent.ts (the
// drafting agent's lifecycle), intake-filing.ts (file and apply), intake-reconcile.ts (the list) and intake-commands.ts
// (the RPC commands). This file only wires them. Dependencies are injected so test/intake.test.ts can drive it with a
// fake PaseoApi and a fake gh.
import type { RequestRow } from "../shared/contracts.ts";
import { lightChoice, models, providers, type LightSpec } from "./drafting-agent.ts";
import { createIntakeAgent } from "./intake-agent.ts";
import { createDraftCommands, createFiledCommands } from "./intake-commands.ts";
import { createIntakeContext, type Api, type IntakeDeps } from "./intake-context.ts";
import { createIntakeFiling } from "./intake-filing.ts";
import { createIntakeReconcile } from "./intake-reconcile.ts";

export { META_KEY, metaOf, NOT_APPLIED, USED_TOOL, type IntakeDeps, type RequestMeta } from "./intake-context.ts";

export function createIntake(deps: IntakeDeps) {
  const ctx = createIntakeContext(deps);
  const agent = createIntakeAgent(ctx);
  const filing = createIntakeFiling(ctx, agent);
  const rec = createIntakeReconcile(ctx, agent, filing);
  const { reconcile, touch } = rec;

  return {
    rows: ctx.list,
    inflight: ctx.inflight,
    reconcile,
    forgetRepo: ctx.forgetRepo,
    ...createDraftCommands(ctx, agent, filing, rec),
    ...createFiledCommands(ctx, agent, filing, rec),

    providers: async (api: Api, provider?: string) => {
      touch(api);
      const settings = await deps.settings();
      const { options, current, ranked } = await providers(api, provider ?? (settings.requests.provider || undefined));
      const shown = provider ?? current;
      const listed = shown ? await models(api, shown) : [];
      const lights = (await deps.lightModels?.()) ?? new Map<string, LightSpec>();
      const top = ranked[0] ? lightChoice(await models(api, ranked[0]), lights.get(ranked[0])) : null;
      const suggestion = ranked[0] && top?.model ? { provider: ranked[0], model: top.model.id, modelLabel: top.model.label, thinking: top.thinking } : null;
      return { providers: options, current, suggestion, models: listed.map((m) => ({ id: m.id, label: m.label })) };
    },

    subscribe(api: Api, push: (rows: RequestRow[]) => void, signal: AbortSignal) {
      if (signal.aborted) return;
      ctx.subscribers.add(push);
      signal.addEventListener("abort", () => ctx.subscribers.delete(push), { once: true });
      push(ctx.list());
      void reconcile(api);
    },

    async refresh(api: Api) {
      // A pass already running may have read GitHub before the user's change: wait for it, then run a fresh one.
      const running = rec.running();
      if (running) await running;
      await reconcile(api);
    },
  };
}
export type Intake = ReturnType<typeof createIntake>;
