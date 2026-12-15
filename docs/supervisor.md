# Supervisor

The **supervisor** replaces the legacy `overseer` as your repository's standby advisor and unattended operator. The APM engine still runs the delivery loop (starting, tracking, and routing every worker).

## Modes

Switch modes live at any time from the **APM panel (Engine → Supervisor)**, **APM Settings → Supervisor**, or `apm-flow supervisor mode <idle|copilot|autopilot>`. The change takes effect immediately with no restart:

- **Idle** — Does nothing. No event reaches an agent (0 cost). Best while you are actively working with APM yourself.
- **Copilot** — Advises only. Listens to APM events and signals, writes its advice directly onto each decision card in `report.language`, and takes no action.
- **Autopilot** — Clicking **Autopilot** archives any previous supervisor chat and immediately creates a fresh Autopilot agent bound exclusively to your authorization (`authorizedAgentId`). Only that exact maintainer-authorized agent can run the deterministic gated commands `apm-flow supervisor approve` (qualified PR approval via your authenticated `gh` account after live CI/verifier verification) and `apm-flow supervisor allow` (bounded `<= 6h` worktree-scoped worker permissions). If that agent stops, the engine pauses Autopilot and notifies you to re-authorize with one click — it never auto-mints a privileged replacement.

See [workflow/spec/supervisor.md](../workflow/spec/supervisor.md) for the full specification of event selection, delivery leases, escalation, and Autopilot PR approval gates.
