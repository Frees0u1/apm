# Orchestrator discipline

Why the overseer reads only report envelopes and routes by a table. The rules are in [workflow/spec/report.md](../../workflow/spec/report.md); this note records the problem and the sources.

## The problem

In earlier runs of this workflow the overseer skill said "orchestrate only" in prose. It did not hold. The overseer kept re-checking sub-agents: it opened transcripts, read diffs and re-ran verifications. That filled its context, slowed the loop and duplicated the verifier. Agent hand-backs were free-form JSON lines that were hard to find in long messages, so the overseer read whole messages to find out what happened.

Prose describes the role, but nothing in the loop made the right action the easy one. The fix makes it structural:

1. **One output contract for every role.** Every agent ends with one `apm-report` block with closed enums for `status` and `next`. It is machine-checked, and the rest of the message is for the GitHub trail.
2. **Deterministic routing.** Each role and status maps to one overseer action. A missing report is asked for once, then marked stuck. The overseer never fills a gap by reading transcripts or diffs, and any quality doubt goes to the verifier.
3. **Compact state.** `agents.md` holds one line per agent. `apm-flow status` and `watch` print a role reminder each time they return.
4. **A hard boundary where the provider allows it.** An optional Claude Code PreToolUse hook denies edits, diffs and transcript reads in the overseer session.

## Sources

- Anthropic, "How we built our multi-agent research system" (J. Hadfield et al., 13 June 2025), <https://www.anthropic.com/engineering/multi-agent-research-system>. On delegation: "Each subagent needs an objective, an output format, guidance on the tools and sources to use, and clear task boundaries." Subagents work in their own context windows and condense the most important tokens for the lead agent. This is the basis for the brief structure and the condensed envelope.
- OpenAI Agents SDK, "Agent orchestration", <https://openai.github.io/openai-agents-python/multi_agent/>, and "Agents", <https://openai.github.io/openai-agents-python/agents/>. "A manager agent keeps control of the conversation and calls specialist agents through `Agent.as_tool()`." Specialists can declare an `output_type` for structured output. This is the basis for the manager-keeps-control pattern and the per-role output contract.
- T. Fei et al., "CodeDelegator: Mitigating Context Pollution via Role Separation in Code-as-Action Agents", arXiv:2601.14914 (January 2026), <https://arxiv.org/abs/2601.14914>. A persistent Delegator decomposes tasks, writes specifications and monitors progress "without executing code". Each Coder starts with a clean context, "preventing debugging traces from polluting the Delegator's context". This is the basis for never letting worker transcripts and diffs into the overseer.
- N. Patel, "Dynamic Attentional Context Scoping: Agent-Triggered Focus Sessions for Isolated Per-Agent Steering in Multi-Agent LLM Orchestration", arXiv:2604.07911 (April 2026), <https://arxiv.org/abs/2604.07911>. The orchestrator in Registry mode "holds only lightweight per-agent status summaries (<=200 tokens each)". It loads one agent's full context only when that agent requests steering. APM goes further, with one line per agent, and routes steering through the verifier or a call-back instead of loading context.

Only the abstracts and pages cited above were read; the quotes are from them.

## What stays provider-specific

The hook relies on Claude Code's PreToolUse hooks, and on subagent tool calls carrying an `agent_id` so that implementers in the same session are not blocked. Codex and other providers get the envelope, the routing table and the reminders, which need no provider support.

## Related research

[How APM can learn from delivery failures](delivery-quality.md) proposes a separate process for diagnosis, experiments and recovery.
