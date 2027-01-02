// The quota recovery check on the board: a provider held by a recovery probe shows a check, not a quota pause.
// Pure view functions only: no network, no engine.
import assert from "node:assert/strict";
import test from "node:test";
import { t } from "../client/i18n/index.ts";
import { providerIndicator, quietRow } from "../client/engine-text.ts";
import { inFlightFacts } from "../client/in-flight.ts";
import { engineChips } from "../shared/engine-chips.ts";
import { ENGLISH, renderMessage, type Translate } from "../shared/i18n/render.mjs";
import { engineHeader, engineWord, probeHeld, providerWord, quotaOut, PROBE_WAIT_DETAIL, type EngineStatus } from "../shared/panel.ts";

const NOW = Date.parse("2026-12-31T10:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const zh: Translate = { message: (msg, fallback) => renderMessage("zh-CN", msg, fallback) };
const en: Translate = { message: (msg, fallback) => renderMessage("en", msg, fallback) };

const status = (providers: object[], over: Record<string, unknown> = {}): EngineStatus =>
  ({
    host: { checkout: "/x", running: true, lastTick: at(12_000), error: null }, error: null, pauses: [], counts: { runs: 0 }, openDecisions: 0,
    panel: { health: { lastTick: at(12_000), error: null }, stale: false, providers, attention: 0, supervisorMode: "copilot", supervisor: { online: true } },
    ...over,
  }) as never;
const fact = (over: object = {}) => ({ provider: "claude", run: "r1", issue: 2600, role: "implementer", awaiting: null, usage: "unknown" as const, ...over });
const probing = (probe: object | undefined = fact(), name = "claude") => ({
  name, allowed: true, running: [], pause: null, quota: null,
  status: { available: false, kind: "probe", detail: PROBE_WAIT_DETAIL, pausePercent: null, resetsAt: null, ...(probe ? { probe } : null) },
});
const legacy = (name = "claude") => ({ ...probing(undefined, name), status: { available: false, kind: "threshold", detail: PROBE_WAIT_DETAIL, pausePercent: null, resetsAt: null } });
const quotaOnly = (name = "codex") => ({ name, allowed: true, running: [], pause: null, quota: null, status: { available: false, kind: "threshold", detail: "5h 95% >= 90%", pausePercent: 90, resetsAt: null } });
const manual = (name = "codex") => ({ name, allowed: true, running: [], pause: { id: "p", kind: "pause", at: at(1000), by: "alice", provider: name }, quota: null, status: null });

test("AC-1: the only allowed provider in a probe wait is recovering, not quota", () => {
  const s = status([probing()]);
  assert.equal(quotaOut(probing() as never), false);
  assert.equal(engineHeader(s, NOW).state, "recovering");
  assert.equal(engineWord("recovering"), "Checking quota");
  assert.equal(engineWord("recovering", zh), "额度检查中");
});

test("AC-2: header line names the provider and issue, the usage state, the permission wait and the active runs", () => {
  assert.equal(engineHeader(status([probing()]), NOW).line, "quota recovery check: claude #2600 · check in progress");
  assert.equal(engineHeader(status([probing(fact({ usage: "below" }))]), NOW).line, "quota recovery check: claude #2600 · quota restored, verifying");
  assert.equal(
    engineHeader(status([probing(fact({ awaiting: "permission", usage: "below", issue: null }))], { counts: { runs: 2 } }), NOW).line,
    "quota recovery check: claude · waiting for permission · quota restored, verifying · 2 runs active",
  );
  assert.equal(engineHeader(status([probing(fact({ awaiting: "permission" }))], { counts: { runs: 1 } }), NOW, zh).line, "额度恢复检查：claude #2600 · 等待授权 · 检查进行中 · 1 个运行进行中");
  // Mixed providers: a probe with a quota pause or a manual pause is still a check.
  assert.equal(engineHeader(status([probing(), quotaOnly()]), NOW).state, "recovering");
  assert.equal(engineHeader(status([probing(), manual()]), NOW).state, "recovering");
  // A real quota pause and a manual pause keep their state.
  assert.equal(engineHeader(status([quotaOnly()]), NOW).state, "quota");
  assert.equal(engineHeader(status([manual("claude"), manual("codex")]), NOW).state, "paused");
  // A provider with headroom keeps the engine running.
  const open = { name: "codex", allowed: true, running: [], pause: null, quota: null, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } };
  assert.equal(engineHeader(status([probing(), open]), NOW).state, "running");
});

test("AC-3: an older engine sends only the detail string, and the board still shows the check", () => {
  const p = legacy();
  assert.equal(probeHeld(p as never), true);
  assert.equal(engineHeader(status([p]), NOW).state, "recovering");
  assert.equal(engineHeader(status([p]), NOW).line, "quota recovery check: claude · check in progress");
  assert.deepEqual(providerWord(p as never), { text: "checking quota", tone: "warning" });
  assert.deepEqual(providerWord(p as never, zh), { text: "额度检查中", tone: "warning" });
  assert.equal(providerIndicator(p as never, "claude", NOW, t).state, "Auto · Recovery check");
  // The shape an older engine sends (kind "threshold") and a kind-less gate both count as a probe. Another detail does not.
  assert.equal(p.status.kind, "threshold");
  assert.equal(probeHeld({ ...p, status: { ...p.status, kind: null } } as never), true);
  assert.equal(quotaOut(p as never), false);
  assert.equal(probeHeld({ ...p, status: { ...p.status, detail: "5h 95% >= 90%" } } as never), false);
});

test("provider card: the state indicator is yellow for the probe, not red, and its tooltip names the issue and a permission wait (#2876)", () => {
  const p = probing(fact({ awaiting: "permission" }));
  const ind = providerIndicator(p as never, "claude", NOW, t);
  assert.deepEqual([ind.tone, ind.state, ind.lines], ["yellow", "Auto · Recovery check", ["Probe run #2600", "Waits for permission"]]);
  assert.equal(providerWord(p as never).text, "checking quota");
  // A real quota gate with no pause is the quota wall.
  assert.deepEqual([providerIndicator(quotaOnly() as never, "codex", NOW, t).tone, providerIndicator(quotaOnly() as never, "codex", NOW, t).state], ["red", "Auto · Quota wall"]);
  assert.deepEqual(providerWord(quotaOnly() as never), { text: "paused · quota", tone: "warning" });
});

test("chips: the booth names the probe, the usage state and the runs", () => {
  const labels = (tr: Translate, s: EngineStatus) => engineChips(s, null, null, NOW, { tr }).chips.map((c) => c.label);
  const s = status([probing(fact({ awaiting: "permission", usage: "below" }))], { counts: { runs: 2 } });
  assert.deepEqual(labels(ENGLISH, s).slice(0, 4), ["Checking claude #2600", "Waiting for permission", "Quota restored, verifying", "2 runs active"]);
  assert.deepEqual(labels(en, s).slice(0, 4), labels(ENGLISH, s).slice(0, 4));
  assert.deepEqual(labels(zh, s).slice(0, 4), ["检查 claude #2600", "等待授权", "额度已恢复，正在验证", "2 个运行进行中"]);
});

test("AC-4: In flight shows a localized probe tag, not the English reason", () => {
  const reason = "quota: claude unavailable (waiting for the quota recovery probe)";
  const wait = { kind: "fix" as const, position: 1, why: reason, fact: { kind: "probe", provider: "claude", probe: fact({ awaiting: "permission" }) } };
  const facts = inFlightFacts({ stage: "queued", merge: null, now: NOW, t, wait });
  const probe = facts.find((f) => f.class === "probe");
  assert.equal(probe?.label, "claude recovery check · #2600 · waiting for permission");
  assert.equal(facts.some((f) => f.class === "reason"), false);
  const bare = inFlightFacts({ stage: "queued", merge: null, now: NOW, t, wait: { ...wait, fact: { kind: "probe", provider: "claude" } } });
  assert.equal(bare.find((f) => f.class === "probe")?.label, "claude recovery check");
});

test("AC-4: the Quiet row names the recovery check and the provider", () => {
  const quiet = { until: null, reason: "exhausted", provider: "claude", cause: "probe" as const, probe: { provider: "claude", issue: 2600 } };
  assert.deepEqual(quietRow(quiet, t), {
    title: "Quiet during a quota recovery check", meta: "Provider claude · #2600", chip: "Recovery check", a11y: "Reason: Recovery check, Provider claude · #2600",
  });
  assert.equal(quietRow({ ...quiet, probe: undefined }, t).meta, "Provider claude");
  // Without a cause the row keeps its quota words.
  assert.equal(quietRow({ until: null, reason: "exhausted", provider: "claude" }, t).chip, "Out of quota");
});
