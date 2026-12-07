"""Capture aggregate APM and Agent Usage metrics without copying transcripts."""
import argparse
import collections
import datetime as dt
import json
from pathlib import Path
import re
import sqlite3
from zoneinfo import ZoneInfo

SGT = ZoneInfo("Asia/Singapore")
METRICS = ("r", "i", "o", "cr", "cw", "rz")
QUOTA = re.compile(r"(individual|third-party) quota reached", re.I)
TIMELINE = """
select t.item_type, json_extract(t.row, '$.timestamp'), x.text_json,
       json_extract(t.row, '$.providerPromptText')
from timeline_rows t
join timeline_scopes s on s.id = t.scope_id
left join timeline_text x using(scope_id, seq_start)
where s.agent_id = ? and s.subagent_id is null and t.retired_by is null
and t.item_type in ('assistant_message', 'user_message')
order by x.seq
"""


def timestamp(value):
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(SGT)


def read_json(path):
    return json.loads(path.read_text())


def capture(start, end, repo_state, paseo):
    def within(value):
        return bool(value) and start <= timestamp(value) < end

    usage_file = paseo / "plugin-data/agent-usage-plugin/state.json"
    usage = read_json(usage_file)
    dashboard = collections.defaultdict(collections.Counter)
    for key, values in usage["buckets"].items():
        hour, harness, model, _ = key.split("\x01", 3)
        if start <= dt.datetime.fromisoformat(hour).replace(tzinfo=SGT) < end:
            dashboard[f"{harness}|{model}"].update({k: values.get(k, 0) for k in METRICS})

    runs = [read_json(path) for path in (repo_state / "runs").glob("*.json")]
    runs.sort(key=lambda run: timestamp(run["times"]["admitted"]))
    agent_files = {path.stem: path for path in (paseo / "agents").glob("*/*.json")}
    cohorts = collections.defaultdict(collections.Counter)
    events = collections.Counter()
    agent_ids, seen_sessions, quota_pools = set(), set(), set()
    seen_agents = set()
    previous = {}
    for line in (repo_state / "events.jsonl").read_text().splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if not within(event.get("at")):
            continue
        kind = event.get("kind", "legacy")
        events[kind] += 1
        if kind == "overseer.handoff" and event.get("fromProvider") == event.get("toProvider"):
            events["overseer.handoff.same_provider"] += 1
        if kind == "run" and event.get("to") == "recorded":
            events["worker.recorded"] += 1

    with sqlite3.connect((paseo / "paseo.db").as_uri() + "?mode=ro", uri=True) as db:
        for run in runs:
            times = run["times"]
            agent = (run.get("backend") or {}).get("agentId")
            provider, role = run.get("provider"), run.get("role")
            key = (json.dumps(run.get("ref"), sort_keys=True), role, run.get("phase"), provider, run.get("model"))
            prior = previous.get(key)
            previous[key] = run
            already_seen = agent in seen_agents
            if agent:
                seen_agents.add(agent)
            in_window = within(times["admitted"])
            sid, agent_model = None, None
            if provider and provider.startswith("agy") and agent in agent_files:
                record = read_json(agent_files[agent])
                sid = (record.get("persistence") or {}).get("sessionId") or ""
                if sid.startswith("plugin:"):
                    sid = json.loads(sid[7:]).get("data", {}).get("sessionId")
                agent_model = (record.get("runtimeInfo") or {}).get("model")

            cohort = cohorts[f"{provider}|{agent_model or run.get('model') or 'unknown'}|{role}"]
            sequential_retry = False
            if in_window:
                cohort["admitted"] += 1
                cohort["at_capture:" + run["state"]] += 1
                cohort["asks_on_admitted_runs"] += (run.get("delivery") or {}).get("asks") or 0
                status = (run.get("result") or {}).get("status")
                if status:
                    cohort["result:" + status] += 1
                if times.get("reported"):
                    cohort["reported"] += 1
                    cohort["seconds_to_report_total"] += round((timestamp(times["reported"]) - timestamp(times["admitted"])).total_seconds())
                cohort["attempt_2_plus"] += run.get("attempt", 0) >= 2
                if agent:
                    agent_ids.add(agent)
                    cohort["run_with_agent"] += 1
                    cohort["previously_seen_agent"] += already_seen
                if run.get("attempt", 0) >= 2 and prior:
                    previous_end = prior["times"].get("ended")
                    if previous_end and timestamp(previous_end) <= timestamp(times["admitted"]):
                        sequential_retry = True
                        cohort["sequential_retry_same_role_phase_provider_configured_model"] += 1
                cohort["agy_mapped"] += bool(sid)

            if not sid or sid in seen_sessions:
                continue
            seen_sessions.add(sid)
            first_quota, asks = None, []
            for kind, at, raw, provider_prompt in db.execute(TIMELINE, (agent,)):
                body = provider_prompt if kind == "user_message" and provider_prompt else (json.loads(raw) if raw else None)
                if not at or not isinstance(body, str):
                    continue
                if kind == "assistant_message" and QUOTA.search(body):
                    time = timestamp(at)
                    if first_quota is None or time < first_quota:
                        first_quota = time
                    if within(at):
                        quota_pools.add((sid, provider))
                if kind == "user_message" and body.startswith("Your run ended without a valid apm-report block."):
                    asks.append(timestamp(at))
            if first_quota:
                cohort["agy_asks_after_first_quota"] += sum(start <= ask < end and ask >= first_quota for ask in set(asks))

            records = usage["agy"].get(sid, {}).get("keys", [])
            first_generation = None
            matched = False
            for record in records:
                sec, nano, _, i, o, cr, cw, rz = json.loads(record)
                at = dt.datetime.fromtimestamp(sec, SGT) + dt.timedelta(microseconds=nano // 1000)
                if first_generation is None or at < first_generation[0]:
                    first_generation = (at, i)
                if not start <= at < end:
                    continue
                matched = True
                for name, value in zip(METRICS, (1, i, o, cr, cw, rz)):
                    cohort[f"agy_{name}"] += value
                    if first_quota and at >= first_quota:
                        cohort[f"agy_after_first_quota_{name}"] += value
            if matched:
                cohort["agy_metered_sessions"] += 1
            if first_generation and start <= first_generation[0] < end and in_window:
                if run.get("attempt", 0) >= 2 and not already_seen:
                    cohort["agy_metered_retry_first_generations"] += 1
                    cohort["agy_retry_first_generation_i"] += first_generation[1]
                    if sequential_retry:
                        cohort["agy_metered_sequential_retry_first_generations"] += 1
                        cohort["agy_sequential_retry_first_generation_i"] += first_generation[1]

    return {
        "window_sgt": [start.isoformat(), end.isoformat()],
        "captured_sgt": dt.datetime.now(SGT).isoformat(),
        "plugin_file_mtime_sgt": dt.datetime.fromtimestamp(usage_file.stat().st_mtime, SGT).isoformat(),
        "worker_distinct_agent_ids": len(agent_ids),
        "agy_quota_sessions_by_pool": dict(collections.Counter(pool for _, pool in quota_pools)),
        "worker_cohorts": {key: dict(values) for key, values in sorted(cohorts.items()) if any(values.values())},
        "events_in_window": dict(events),
        "machine_dashboard": {key: dict(values) for key, values in sorted(dashboard.items())},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("start", help="Inclusive ISO timestamp with offset, on an hour")
    parser.add_argument("end", help="Exclusive ISO timestamp with offset, on an hour")
    parser.add_argument("--repo-state", type=Path, default=Path.home() / ".local/state/apm/Frees0u1-apm")
    parser.add_argument("--paseo", type=Path, default=Path.home() / ".paseo")
    args = parser.parse_args()
    bounds = []
    for value in (args.start, args.end):
        instant = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.tzinfo is None or instant.minute or instant.second or instant.microsecond:
            parser.error("window bounds must be on the hour and include an offset")
        bounds.append(instant.astimezone(SGT))
    if bounds[0] >= bounds[1]:
        parser.error("start must precede end")
    snapshot = capture(*bounds, args.repo_state.expanduser().resolve(), args.paseo.expanduser().resolve())
    print(json.dumps(snapshot, indent=2, sort_keys=True))
