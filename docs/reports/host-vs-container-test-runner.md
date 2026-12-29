# Host vs Container Test Runner Report

**Experiment dates:** 2026-12-28 to 2026-12-30 (UTC+8)
**Switch time (container to host):** `2026-12-29T12:28:56+08:00`
**Tracking issues:** #2268, #2270, #2323

## 1. Summary and Recommendation

Running `apm-flow test` in a Linux container with an 8-core VM cap (on a 12-core macOS host) kept `fseventsd` healthy. Compared with the host runner, it cut median full-test wall time by 3.7x, lowered active host load by 3.8x, and raised local-to-CI agreement.

- **Recommendation for this repository:** Enable `testContainer: {}` in `.github/apm/config.yml`, and cap the macOS container VM at about two-thirds of host CPU cores (8 of 12 cores).
- **Recommendation for the APM kit default:** Keep the host runner as the kit default when a repository omits `testContainer`, so existing configs keep working (#2268). Repositories with high file-event test suites on macOS multi-agent hosts should opt in with `testContainer`.

## 2. Experiment Setup and Differences Between Windows

The comparison ran on one 12-core macOS host using `npm run host-load-experiment -- sample --every 5` and the `apm-flow test` run log (`test-runs.jsonl`), alongside the engine run registry.

### Shared Controls

- **Daemon reset:** `fseventsd` restarted before Window 1 (`2026-12-28T11:47+08:00`) and again before Window 2 (`2026-12-29T12:23:06+08:00`).
- **Concurrency settings:** `dispatch.capacity` (`implementer: 5`, `planner: 3`, `verifier: 3`, `reviewer: 3`, `setup: 3`) and `engine.hostLoad.testSlots` (`null`, which yields 2 slots on 12 cores) did not change in any window.
- **Issues crossing the switch:** None.

### Named Differences and Caveats

1. **Window order:** Window 1 ran the container runner first, and Window 2 ran the host runner after PR #2440 removed `testContainer` (merged `2026-12-29T12:24:55+08:00`, recorded default-branch switch at `2026-12-29T12:28:56+08:00`).
2. **VM CPU limit split in Window 1:** At `2026-12-28T12:53:12+08:00`, the maintainer changed the container VM CPU limit from 12 cores to 8 cores. Test slots paused new runs during the VM restart, so no test run failed. This report splits Window 1 at that time into **W1a (12 cores)** and **W1b (8 cores)**.
3. **Host runner improvements merged before Window 2:** PR #2305 (halved file events per full `npm test`) merged before Window 1. PR #2340 (for #2339, shell-builtin identity wrappers kept off test `PATH`) merged at `2026-12-28T12:28+08:00` during W1a. Window 2 therefore measures the improved host runner.
4. **Pre-switch `fseventsd` restart:** `fseventsd` restarted 6 minutes before the Window 2 switch (`12:23:06` vs `12:28:56`). The last sample of W1b (`12:26`) already reflects the reset daemon (`12.7 s` CPU), so raw `last - first` CPU growth for W1b is negative (`-146.0 s`). The table below reports the clean W1b interval ending at `12:23:06` (`281` samples) alongside the full W1b interval (`282` samples).
5. **Early stop of Window 2:** The maintainer ended Window 2 at `2026-12-30T06:45:30+08:00` (`18.23 h`, `219` samples, `79` full runs) instead of waiting for `24 h`. By that time, `load5` exceeded `30` again and active probe timeouts reached `22.4%`, so the outcome was clear.
6. **Other repositories on the same host:** Two other repositories on the host did not set `testContainer` after #2377 (`2026-12-28T18:11+08:00`). Their run logs recorded zero runs during Window 1 and two runs under 1 second during Window 2.

## 3. Window Figures

Active samples are samples within 5 minutes of a running `apm-flow test` invocation.

| Metric | Pre-baseline (host, old daemon) | W1a: Container (12 cores) | W1b: Container (8 cores, clean) | W2: Host (improved) |
| --- | ---: | ---: | ---: | ---: |
| Time range (UTC+8) | `12-28 11:14`–`11:47` | `12-28 11:47`–`12:53` | `12-28 12:53`–`12-29 12:23` | `12-29 12:28`–`12-30 06:45` |
| Duration (hours) | 0.51 | 1.01 | 23.43 (23.51 full) | 18.23 |
| Samples (active) | 7 (7) | 13 (13) | 281 (93) | 219 (85) |
| `fseventsd` RSS MB: first / last / max | 17 / 17 / 17 | 8 / 10 / 12 | 10 / 12 / 13 | 7 / 12 / 16 |
| `fseventsd` CPU s: first / last | 3381.4 / 3576.1 | 51.3 / 150.7 | 158.6 / 951.1 | 13.7 / 3778.6 |
| `fseventsd` CPU growth (total) | +194.7 s | +99.4 s | +792.5 s | +3764.9 s |
| `fseventsd` CPU rate (per hour / per run) | 383.1 s/h / 19.5 s | 98.8 s/h / 2.0 s | 33.8 s/h / 5.9 s | 206.5 s/h / 47.7 s |
| Probe delay ms (all): p50 / p95 / max | 52 / 75 / 75 | 12 / 15 / 15 | 12 / 13 / 53 | 12 / 59 / 89 |
| Probe timeouts (>10 s): all | 2 / 7 (28.6%) | 3 / 13 (23.1%)* | 2 / 281 (0.7%) | 19 / 219 (8.7%) |
| Probe timeouts (>10 s): active | 2 / 7 (28.6%) | 3 / 13 (23.1%)* | 0 / 93 (0.0%) | 19 / 85 (22.4%) |
| `load5` (all): mean / p95 / max | 27.40 / 35.43 / 35.43 | 13.85 / 29.28 / 29.28 | 2.44 / 8.44 / 11.63 | 7.63 / 28.68 / 33.25 |
| `load5` (active): mean / p95 | 27.40 / 35.43 | 13.85 / 29.28 | 4.44 / 10.22 | 17.18 / 31.10 |
| Full runs (container / host / fallbacks) | 10 (0 / 10 / 0) | 50 (48 / 2 / 0) | 135 (135 / 0 / 0) | 79 (0 / 79 / 0) |
| Full run wall time: p50 / p95 / max | 406.7 s / 598.5 s / 598.5 s | 59.4 s / 105.4 s / 338.5 s | 80.5 s / 162.3 s / 181.3 s | 306.5 s / 413.1 s / 435.9 s |
| Implementer handovers (`awaiting-approval`) | — | 46 | 117 | 61 |

*Two of the three W1a probe timeouts occurred in the first 10 minutes (`11:50` and `11:55`) while `load5` was still decaying from `35.43` to `28.80` after the host pre-baseline.

### Peak-Hour Behavior

- **W1b peak hour (`12-28 22:00`, 37 full runs):** `load5` averaged `8.96` (max `11.63`), `fseventsd` used `165.7 s` CPU, probe p50 stayed `12 ms`, and `0 / 12` probes timed out.
- **W2 busy hours (`12-29 21:00`, `12-30 01:00`, `12-30 05:00`–`06:45`, 6–17 full runs/hour):** `load5` averaged `16.7`–`29.1` (max `33.25`), `fseventsd` used `517`–`626 s/h` CPU (14–17% of one core continuously), probe p50 rose to `52`–`58 ms`, and `10 / 41` probes timed out.

## 4. Local Results Compared With CI

We compared each full run that recorded a `head` SHA against completed GitHub Actions workflow runs for that exact commit. The table counts any run without a completed CI conclusion (for example, an unpushed commit or a commit replaced before CI finished) as `unknown`.

| Window | Total runs | With CI conclusion | Agree | Local pass / CI success | Local fail / CI failure | Local fail / CI success | Local pass / CI failure | No CI conclusion |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Pre-baseline (host) | 10 | 7 | 4 / 7 (57.1%) | 4 | 0 | 3 | 0 | 3 |
| W1a: Container (12 cores) | 50 | 41 | 35 / 41 (85.4%) | 35 | 0 | 6 | 0 | 9 |
| W1b: Container (8 cores) | 135 | 103 | 90 / 103 (87.4%) | 88 | 2 | 10 | 3 | 32 |
| W2: Host (improved) | 79 | 67 | 49 / 67 (73.1%) | 48 | 1 | 17 | 1 | 12 |

Container runs agreed with CI more often than host runs (`87.4%` in W1b vs `73.1%` in W2). Under host overload in W2, `local fail / CI success` rose to `25.4%` (`17 / 67`), including commits that failed four times locally at 169–365 s before passing in CI. Zero container runs fell back to the host across all 183 container invocations.

## 5. Best Practices for Containerized `apm-flow test`

1. **Enable `testContainer` per repository on macOS multi-agent hosts.** Add `testContainer: {}` in `.github/apm/config.yml` for Node repositories whose test suites create many temporary files or spawn many git processes.
2. **Cap the container VM at about two-thirds of host CPU cores.** On a 12-core macOS host, an 8-core VM cap (W1b) kept `load5` below the host core count (max `11.63`) and gave `0%` active probe timeouts. Median wall time rose by only `+21 s` compared with 12 cores (`80.5 s` vs `59.4 s`).
3. **Keep `engine.hostLoad.testSlots` at the default (`null`).** The default grants 1 slot per 6 host cores (2 slots on 12 cores) and worked well with an 8-core VM cap and `implementer: 5`.
4. **Provide a custom image or Dockerfile for non-Node stacks.** The default image is `node:<major>` with `git` and `python3`. Repositories using other runtimes (for example, Python with `uv`) should set `testContainer.image` or `testContainer.dockerfile` and `testContainer.setup`, ensuring user `1000:1000` can write `/apm-cache` and run `git`, `tar`, and `sh`.
5. **Restart `fseventsd` after switching off heavy host runs.** If a host already accumulated heavy `fseventsd` load during host testing, run `sudo killall fseventsd` once after enabling `testContainer` and verify health with `apm-flow doctor`.
