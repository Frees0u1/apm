# Incident report: host overload of 2026-12-23

This report tells what happened when too much work overloaded the host of an APM engine on 2026-12-23, why it happened, and what changed. For the practices that come from it, see [best-practices.md, section 6](../best-practices.md#6-the-host-of-the-engine).

All times are UTC. The host is one desktop computer with 12 cores and macOS. It ran the APM engine inside the Paseo daemon, with up to 5 runs for each role (`dispatch.capacity`), and about 20 worktrees that Paseo observed.

## Summary

For about 4 hours, the load on the host was too high. The macOS file event service (`fseventsd`) grew to 15.9 GB of memory and used a full core. Then the login session restarted, and the engine stopped. The engine did not start again by itself, and nothing told the maintainer.

The main cause was the test suite. Each full `npm test` wrote its temporary files inside the worktree, and Paseo observed each worktree for file changes. One run made about 345,000 file events. The engine started new runs with no regard for the load of the host.

The recovery found more problems:

- The engine could not connect to an upgraded Paseo daemon.
- The first host load guard did not recover.
- Each `gh` and `git` call of an agent started Node processes.
- One fix committed a link that replaced the installed dependencies of other checkouts.

## What the maintainer saw

- The computer was slow for hours. `fseventsd` used 15.9 GB and 100% of one core.
- The load average reached 32. 47 GB of memory was in use, and 122 MB was free.
- A 0.4 second engine status call timed out at 15 seconds, 66 to 123 times an hour.
- The login session restarted. After that, the engine did not tick, and the board showed old data.
- After a restart of Paseo, the board showed `Password required` for the engine and the runtime.

## Timeline

| Time (UTC) | Event |
|---|---|
| 12-23, the 11 hours before 14:20 | The Paseo file observer gets 60 to 180 file events a second. |
| 12-23, 10:00 to 14:00 | Engine status calls time out many times each hour. The engine keeps starting new runs. |
| 12-23, 14:20:50 | The login session restarts. The last engine tick is at 14:20:51. |
| 12-23, 14:21:50 | The daemon logs that the APM plugin is not available. The daemon stays in the old session with no name resolution. |
| 12-23, 14:51 and 15:10 | The daemon restarts two times. The engine still does not tick: somebody must load the plugin again by hand. |
| 12-23, before 15:24 | The maintainer stops all APM work and starts the investigation. |
| 12-23, 15:40 | First host load guard merged (#1749). |
| 12-23, 16:40 | CI runs the tests in four shards (#1747), so each fix gets its result sooner. |
| 12-23, 21:13 | Tests write outside the worktree (#1753). |
| 12-23, 21:21 | The report job loads a stopped plugin again (#1751). |
| 12-23, 21:37 | The engine connects through the daemon's owner socket (#1757). Work starts again. |
| 12-23, 22:03 | Doctor names a process with no name resolution (#1751). |
| 12-23, before 22:53 | The host load guard holds new work for more than one hour on a host that is one third busy (#1765). |
| 12-24, 00:00 | The guard judges the CPU by its busy share (#1765). |
| 12-24, 00:03 | The `gh` and `git` wrappers read the token from a short-lived file (#1763). |
| 12-24, 00:34 | A PR removes the tracked `node_modules` link (#1773). |

## Causes

### 1. Tests wrote temporary files inside an observed worktree

A full `npm test` wrote all its temporary files under `.apm/tmp/test-*` in the worktree. Paseo observes each worktree for changes, so the file observer and `fseventsd` got every event.

**Evidence.** A recursive file watch on one worktree during one `npm test` (96 seconds) counted 344,635 events, all under `.apm/tmp`. The daemon counted 36 million file events in about 40 hours. That is about 105 full test runs. Each implementer runs the full suite before each handover, and many implementers ran at the same time.

**Checked, not a cause:** search indexing (off), containers (no container used a worktree), a network drive client (no sync folder). An ignore rule in Paseo does not help: Paseo filters an ignored folder after the event arrives.

### 2. The engine started work on an overloaded host

The engine admitted new runs with no reading of the host. More runs gave more test runs, and more test runs gave more load.

### 3. A stopped plugin stayed stopped

When the login session restarted, the APM plugin stopped inside the Paseo daemon. Paseo does not start a stopped plugin again. Only `apm-flow doctor` showed the problem. No notification went out. The daemon also stayed in the old session with no name resolution, so every call to GitHub failed.

### 4. The engine could not connect to an upgraded daemon

The Paseo daemon came back on a newer version. That version has an owner socket: a local socket that only the user of the daemon can open. That version does not write the credential file that the engine read. The daemon had a password, so it refused the engine's network connection: `Password required`.

### 5. The first host load guard did not recover

The first guard (#1749) used the 5 minute load average. The load average counts processes that wait to run. One `npm test` starts many short processes, so one agent that ran the tests kept the load average above the limit. In one hour the guard extended its pause 11 times. In that hour, the host had these values:

- 3 runs and an empty queue.
- A load average of 18.2 on 12 cores (limit 18.0).
- A CPU that was about one third busy.

The guard never lifted, and it told nobody.

### 6. Each `gh` and `git` call started Node processes

In an agent session, the `gh` wrapper started one Node process for a privacy check and one for the App token. Each remote `git` call started one for the token. On a loaded host, one start took about 1 second. A first fix (#1764) removed a module load from the token command. Under the same load, it saved only about 0.2 seconds.

### 7. A fix committed a link to the dependencies

A worktree often has `node_modules` as a link to the dependencies of the main checkout. `.gitignore` had `node_modules/`, which ignores a folder only. A link is a file to git, so `git add -A` took it, and PR #1768 merged it. Each checkout that merged `main` then had the link in place of its own dependency folder. The same mistake happened before, in #350.

## Fixes

| Issue | PR | What changed |
|---|---|---|
| #1753 | #1754 | Tests write their temporary files in the system temporary folder, outside the worktree. This keeps the events from the Paseo observer and the IDE watchers only. `fseventsd` still processes every event on the volume. |
| #2265 | #2305 | The test git config sets an empty `init.templateDir`, so a `git init` or `git clone` in a fixture copies no sample hooks. One full `npm test` made 1,003,818 file events in the system temporary folder before, and 497,507 after. |
| #1749 | #1750, #1756 | The engine holds new work while the load on the host is too high. A long overload gives one pause. |
| #1765 | #1768 | The guard judges the CPU by its busy share over 5 minutes (default limit 85%). The load average is only a coarse second limit (default 4 for each core). A pause that holds 30 minutes on a host that is still over a limit tells the maintainer. |
| #1751 | #1752, #1759 | The report job loads the plugin again when the engine has not ticked for 10 minutes. Doctor names a process with no name resolution. |
| #1757 | #1758 | The engine and the board connect through the owner socket when it exists. |
| #1763 | #1764, #1769 | The token command loads less code. The wrappers keep the token of each checkout in a file for up to 10 minutes. A `gh` call then starts one Node process (the privacy check). A remote `git` call starts none. |
| #1773 | #1775 | The PR removes the link. `.gitignore` ignores a link of that name too. A test fails when git tracks `node_modules`. |
| #1747 | #1755 | CI runs the tests in four shards. Not a cause of the incident: it made each fix faster to check. |

**Results.** After #1754, one test run made no file events under the observed worktrees. The system temporary folder keeps the events from the Paseo observer and the IDE watchers only. `fseventsd` sees every event on the volume, so a later burst of events can still make it grow (#2265). At the time of the first check it used about 16 MB. After #1768, a host with a load average of 15 and a CPU that was 23% busy was not paused. After #1769, a `gh api` call through the wrapper took 1.05 seconds the first time and 0.48 seconds after that.

## Action items

| # | Action item | Kind | Tracking | Status |
|---|---|---|---|---|
| 1 | The engine holds new work on an overloaded host, lifts the hold when the CPU recovers, and tells the maintainer after 30 minutes. | Code | #1765 | Done |
| 2 | A check outside the plugin finds a stopped engine. The report job loads the plugin again and tells the maintainer. | Code | #1751 | Done |
| 3 | A test fails when a commit tracks `node_modules`. | Code | #1773 | Done |
| 4 | Limit how many full test runs go at one time on one host. | Code | #1780 | Open |
| 5 | Start new work by the CPU headroom, not only stop at the limit. | Code | #1781 | Open |
| 6 | The `git` calls of tests on temporary repositories do not go through the identity wrapper. Now each one starts Node, because each temporary repository is a new checkout. | Code | #1777 | Open |
| 7 | Make a formal release, so that users of the released version get #1758 and #1754. Without #1758, an upgrade of Paseo gives `Password required`. | Release | Maintainer | Planned for 2026-12-24, after the work of the day |
| 8 | A PR that adds a guard that stops work has a test with realistic readings and a recovery test. | Process | #1802 | Done |
| 9 | A performance figure names the load at the time of the measurement. Before and after use the same load. | Process | #1802 | Done |
| 10 | A hotfix merges after the author fixes its review findings. An earlier merge needs a follow-up issue that lists the open findings. | Process | #1802 | Done |

## What went wrong in the response

- **A fix merged before its review fixes.** #1750 merged before the author applied the review findings. The follow-up #1756 applied them.
- **A wrong first measurement.** The first estimate said the token command spent 1.4 seconds on a module load. A measurement under the same load showed 0.2 seconds. Only a second fix (#1769) gave a large saving. Measure before and after under the same load.
- **A hot update hid its own check.** The update stops the ticks on purpose. A plugin check in that time saw a stale engine and recorded it. #1752 drops that record, and the second look comes at least 2 minutes after the first.
- **The tracked link (#1773).** An agent reported it from its own worktree, where the type check failed. Two finished worktrees kept the link as their only change, and cleanup kept them. The preflight warning showed them.
- **The first guard measured the wrong thing.** The author wrote it during the incident, with the load average as the only CPU reading. In normal work it did not lift. Before you turn on a guard, test it with a realistic reading.
