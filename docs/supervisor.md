# Supervisor

The **supervisor** replaces the legacy `overseer` as your repository's standby advisor and unattended operator. The APM engine still runs the delivery loop (starting, tracking, and routing every worker).

## Modes

Switch modes live at any time from the **APM panel (Engine → Supervisor)**, **APM Settings → Supervisor**, or `apm-flow supervisor mode <idle|copilot|autopilot>`. The change takes effect immediately with no restart:

- **Idle** — Does nothing. No event reaches an agent (0 cost). Best while you are actively working with APM yourself.
- **Copilot** — Advises only. Listens to APM events and signals, writes its advice directly onto each decision card in `report.language`, and takes no action.
- **Autopilot** — Runs unattended. Answers allowed stalled decisions, queues one-time stale-target verifier recovery, pauses itself when quota runs out, and notifies you only when human judgment is needed. When claimed from a maintainer-authorized session (`apm-flow supervisor start`), it can also handle routine worktree-scoped permissions and approve qualified PRs under strict safety gates (an engine-created agent never self-escalates permissions or self-approves as a bot).

See [workflow/spec/supervisor.md](../workflow/spec/supervisor.md) for the full specification of event selection, delivery leases, escalation, and Autopilot PR approval gates.
