# Supervisor

The **supervisor** replaces the legacy `overseer` as your repository's standby advisor and unattended operator. The APM engine still runs the delivery loop (starting, tracking, and routing every worker).

## Modes

Switch modes live at any time from the **APM panel (Engine → Supervisor)**, **APM Settings → Supervisor**, or `apm-flow supervisor mode <idle|copilot|autopilot>`. The change takes effect immediately with no restart:

- **Idle** — Does nothing. No event reaches an agent (0 cost). Best while you are actively working with APM yourself.
- **Copilot** — Advises only. Listens to APM events and signals, writes its advice directly onto each decision card in `report.language`, and takes no action.
- **Autopilot** — Runs unattended. Handles routine worktree-scoped permissions, allowed stalled decisions, and qualified PR approvals under strict safety gates; pauses itself when quota runs out; notifies you only when human judgment is needed.

See [workflow/spec/supervisor.md](../workflow/spec/supervisor.md) for the full specification of event selection, delivery leases, escalation, and Autopilot PR approval gates.
