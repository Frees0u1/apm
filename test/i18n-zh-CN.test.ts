// The zh-CN parts (client/i18n/zh-CN): each part holds its own prefixes, keeps the kept terms and placeholders,
// and a part in `complete` has every English key of its prefixes.
import assert from "node:assert/strict";
import test from "node:test";
import en, { type Message } from "../client/i18n/catalogs/en.ts";
import sharedEn from "../shared/i18n/catalogs/en.mjs";
import sharedZh from "../shared/i18n/catalogs/zh-CN.mjs";
import apm from "../client/i18n/zh-CN/apm.ts";
import forYou from "../client/i18n/zh-CN/for-you.ts";
import settings from "../client/i18n/zh-CN/settings.ts";
import shell from "../client/i18n/zh-CN/shell.ts";
import tasks from "../client/i18n/zh-CN/tasks.ts";
import zhCN from "../client/i18n/catalogs/zh-CN.ts";
import { createI18n } from "../client/i18n/index.ts";
import { age, bannerLead, formatSummaryCheck, formatSummaryStats } from "../client/format.ts";
import { allowsText, recAttribution } from "../client/recommendation.ts";
import { columnTitle } from "../client/state-icon.ts";
import { prSummary } from "../shared/contracts.ts";
import { formProblems } from "./i18n-catalog-check.ts";

const PARTS: Record<string, { messages: object; prefixes: string[] }> = {
  settings: { messages: settings, prefixes: ["settings.", "common.", "i18n.", "about."] },
  "for-you": { messages: forYou, prefixes: ["needsYou.", "review.", "supervisor.", "inFlight.", "merged.", "followUp."] },
  tasks: { messages: tasks, prefixes: ["tasks.", "brief.", "requests."] },
  apm: { messages: apm, prefixes: ["engine.", "runs.", "agents."] },
  shell: { messages: shell, prefixes: ["stats.", "shell.", "sidebar.", "docs.", "board.", "kept.", "kit."] },
};
// The parts that have every English key of their prefixes. A child adds its part here when it is done.
const complete = ["settings", "tasks", "for-you", "apm", "shell"];

const labelNames = {
  "board.manual.label": ["Manual"],
  "board.manual.a11y": ["Manual"],
  "tasks.column.ready": ["Ready"],
  "tasks.column.working": ["Working"],
  "tasks.column.pendingreview": ["PendingReview"],
  "tasks.tags.manualA11y": ["Manual"],
  "engine.pause.intro.noNew": ["Ready", "Backlog"],
  "review.epic.chip": ["Epic"],
  "review.epic.summary": ["Epic"],
  "kit.decision.option.block.effect": ["Blocked"],
  "kit.decision.option.giveUpWorker.effect": ["Triage"],
  "kit.decision.stalled.dropIssuePr.effect": ["Triage"],
  "kit.decision.stalled.dropIssue.effect": ["Triage"],
  "kit.decision.blocked.question": ["Blocked"],
  "kit.decision.blocked.unblock.effect": ["Blocked"],
  "kit.decision.blocked.drop.effect": ["Triage"],
  "kit.decision.handback.manual.effect": ["Manual"],
  "kit.decision.merge.reply.effect": ["Blocked"],
  "kit.decision.stageAccept.question": ["PendingReview"],
  "kit.decision.stageAccept.accept.effect": ["Ready"],
  "kit.cards.action.ready": ["Ready"],
  "agents.lane.blocked": ["Blocked"],
};

test("Blocked controls describe the issue regardless of the repository label", () => {
  const { t, setLanguage } = createI18n([en, zhCN]);
  setLanguage("zh-CN");
  assert.equal(t("tasks.blocked.title"), "已阻塞");
  assert.equal(t("tasks.blockedPreview.a11y", { ref: "#12" }), "#12 已阻塞：阅读并回复");
});

test("Tasks preserves state names and identifies the issue and result", () => {
  const { t, setLanguage } = createI18n([en, zhCN]);
  setLanguage("zh-CN");
  for (const state of ["Ready", "Working", "PendingReview", "Blocked", "Needs QA"]) {
    assert.equal(columnTitle(state, t), state);
  }
  const number = 42;
  const error = "超时";
  assert.equal(t("tasks.card.moveA11y", { number }), "变更 #42 的状态");
  assert.equal(t("tasks.move.failed", { number, error }), "无法变更 #42 的状态。超时");
  for (const from of ["Working", "Needs QA", t("tasks.state.none")]) {
    assert.equal(t("tasks.move.failedBack", { number, error, from }), `无法变更 #42 的状态。已恢复为 ${from}。超时`);
  }
  const state = "Needs QA";
  assert.equal(t("tasks.reply.unblockA11y", { number, state }), "回复 #42 并将其状态变更为 Needs QA");
  assert.equal(t("tasks.reply.doneMoved", { state }), "已回复，状态已变更为 Needs QA");
});

function checkLabels(messages: Partial<Record<string, Message>>) {
  for (const [key, names] of Object.entries(labelNames)) {
    const message = messages[key];
    assert.ok(message, `${key}: missing message for ${names.join(", ")}`);
    const forms = typeof message === "string" ? [message] : Object.values(message);
    for (const name of names) {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const exact = new RegExp(`(?<![A-Za-z0-9_])${literal}(?![A-Za-z0-9_]|:[A-Za-z0-9_])`);
      for (const form of forms) assert.match(form, exact, `${key}: expected ${name}`);
    }
  }
}

const zhMessages: Partial<Record<string, Message>> = { ...sharedZh.messages };
for (const part of Object.values(PARTS)) Object.assign(zhMessages, part.messages);

test("each zh-CN label reference keeps the exact GitHub name in every form", () => {
  checkLabels(zhMessages);
});

test("zh-CN For you card terms match the rest of the board", () => {
  assert.equal(zhMessages["shell.tab.reviews"], "For you");
  assert.equal(zhMessages["settings.apm.backForYou"], "For you");
  assert.equal(zhMessages["settings.apm.backForYouA11y"], "返回 For you");
  assert.equal(zhMessages["needsYou.title"], "需要你");
  assert.equal(zhMessages["needsYou.title"], zhMessages["sidebar.tile.needsYou"]);
  assert.match(String(zhMessages["needsYou.filter.label"]), new RegExp(`“${zhMessages["needsYou.title"]}”`));
  assert.equal(zhMessages["needsYou.decision.worker"], "执行者");
  assert.match(String(zhMessages["needsYou.decision.brokerDenied"]), /^权限仲裁已拒绝：/);
  for (const [key, message] of Object.entries(zhMessages)) {
    const forms = typeof message === "string" ? [message] : Object.values(message ?? {});
    for (const form of forms) assert.doesNotMatch(form, /(?<!等)待你处理/, `${key}: the view is named 需要你`);
  }
});

test("zh-CN messages capitalize Agent outside placeholders and code", () => {
  for (const [key, message] of Object.entries(zhMessages)) {
    const forms = typeof message === "string" ? [message] : Object.values(message ?? {});
    for (const form of forms) {
      const prose = form.replace(/`[^`]*`|\{[^}]*\}/g, " ");
      assert.doesNotMatch(prose, /\bagent\b/, key);
    }
  }
});

test("zh-CN panel text keeps one term for hold, suspended run, provider and profile", () => {
  for (const [key, text] of Object.entries(sharedZh.messages)) {
    if (!key.startsWith("kit.panel.")) continue;
    const forms = typeof text === "string" ? [text] : Object.values(text);
    for (const form of forms) {
      assert.doesNotMatch(form, /搁置/, `${key}: a hold reads 挂起`);
      assert.doesNotMatch(form, /Provider|配置(?!档)/, `${key}: use 提供方 and 配置档`);
    }
    if (key.startsWith("kit.panel.holds.title")) {
      assert.match(String(text), /已挂起/, key);
      assert.doesNotMatch(String(text), /休眠|等你处理/, `${key}: a hold is not a suspended run`);
    }
    if (/suspend|slot\.suspended/.test(key)) {
      assert.match(JSON.stringify(text), /等你处理/, `${key}: a suspended run reads 等你处理`);
    }
    if (/suspend|slot\.suspended|event\.clear/.test(key)) {
      assert.doesNotMatch(JSON.stringify(text), /挂起|休眠/, `${key}: 挂起 is for a hold only`);
    }
  }
  // The client keys that show a suspended run use the same term as the panel text.
  for (const [key, text] of Object.entries(zhMessages)) {
    if (!/^(runs\.suspended\.|brief\.suspended\.)/.test(key)) continue;
    assert.doesNotMatch(JSON.stringify(text), /挂起|休眠/, `${key}: a suspended run reads 等你处理`);
  }
  // The panel state words follow the engine control terms (停止领取, 收尾, 停用).
  assert.equal(sharedZh.messages["kit.panel.status.state.no-new"], zhMessages["engine.control.noNewState"]);
  for (const [key, text] of Object.entries(sharedZh.messages)) {
    if (key.startsWith("kit.panel.")) assert.doesNotMatch(JSON.stringify(text), /新活|不接新|排空|关闭/, `${key}: use 停止领取, 收尾 and 停用`);
  }
});

test("zh-CN cards, waiting, For you, notice and server text keep one term per meaning", () => {
  const groups = /^kit\.(cards|waiting|forYou\.reason|notify|server)\./;
  for (const [key, text] of Object.entries(sharedZh.messages)) {
    if (!groups.test(key)) continue;
    const forms = typeof text === "string" ? [text] : Object.values(text);
    for (const raw of forms) {
      // A placeholder, a config key and a command stay as written.
      const form = raw.replace(/\{[^}]*\}|engine\.hostLoad|apm-flow(?: [a-z-]+)+/g, "");
      assert.doesNotMatch(form, /搁置/, `${key}: a hold reads 挂起`);
      assert.doesNotMatch(form, /您|检出副本|Supervisor|supervisor|\bengine\b|\btick\b|\bimplementer\b|\brun\b|provider/i, `${key}: use 你, 检出目录, 监督者, 引擎, 周期, 实现者, 运行 and 提供方`);
    }
  }
  // The notice names the button as the zh-CN board shows it.
  assert.match(String(sharedZh.messages["kit.notify.supervisor.reauth-needed.message"]), new RegExp(`“${zhMessages["engine.banner.createSupervisor"]}”`));
  // Blocked names the state in words: the state label of a repository can have another name, so no labelNames entry applies.
  assert.equal(sharedZh.messages["kit.forYou.reason.blocked"], zhMessages["tasks.blocked.title"]);
  assert.equal(sharedZh.messages["kit.notify.issue.blocked.title"], zhMessages["tasks.blocked.title"]);
});

test("zh-CN decision cards use one term for hold, Agent and provider", () => {
  for (const [key, message] of Object.entries(sharedZh.messages)) {
    if (!key.startsWith("kit.decision.")) continue;
    const forms = typeof message === "string" ? [message] : Object.values(message ?? {});
    for (const form of forms) assert.doesNotMatch(form.replace(/\{[^}]*\}/g, ""), /搁置|暂挂|代理|provider/, `${key}: use 挂起, Agent and 提供方`);
  }
  assert.equal(sharedZh.messages["kit.decision.option.hold.label"], "挂起");
  assert.equal(sharedZh.messages["kit.decision.verifierLoop.hold.label"], "挂起");
  // Role words stay English on the cards; the close and new-agent buttons name their action.
  assert.match(String(sharedZh.messages["kit.decision.stalled.retryReviewer.label"]), /reviewer/);
  assert.match(String(sharedZh.messages["kit.decision.option.close.label"]), /关闭/);
  assert.match(String(sharedZh.messages["kit.decision.quotaHandoff.fresh.label"]), /Agent/);
});

test("label checks reject missing names, changed case and partial matches", () => {
  const key = "engine.pause.intro.noNew";
  for (const other of ["Backlog", "ready和Backlog", "NotReady和Backlog"]) {
    assert.throws(() => checkLabels({ ...zhMessages, [key]: { one: "Ready和Backlog", other } }),
      /engine\.pause\.intro\.noNew: expected Ready/);
  }
  assert.throws(() => checkLabels({ ...zhMessages, [key]: undefined }), /engine\.pause\.intro\.noNew:.*Ready/);
  assert.throws(() => checkLabels({ ...zhMessages, "review.epic.chip": "Epic:Parked" }), /review\.epic\.chip: expected Epic/);
});

test("ordinary ready, design and epic text can use Chinese", () => {
  checkLabels({
    ...zhMessages,
    "requests.row.draftReady": "草稿已就绪",
    "kit.cards.action.reviewDesign": "评审设计",
    "followUp.schedule.manual": "手动",
    "tasks.epic.switch": "史诗 #{n} 的派发",
    "tasks.epic.value": "史诗 #{n} 派发：{value}",
    "tasks.epic.parkedDone": "已暂停史诗 #{number}",
    "tasks.epic.releasedDone": "已放行史诗 #{number}",
    "tasks.epic.unchanged": "史诗 #{number} 已是该状态",
    "tasks.epic.parkFailed": "无法暂停史诗 #{number}。{error}",
    "tasks.epic.releaseFailed": "无法放行史诗 #{number}。{error}",
  });
});

test("request controls distinguish dismissal from closure and keep short button labels", () => {
  assert.notEqual(zhMessages["requests.toast.dismiss"], zhMessages["requests.row.close"]);
  for (const key of ["requests.preview.confirm", "requests.preview.regenerating", "requests.row.settingType"]) {
    assert.match(String(zhMessages[key]), /^\p{Script=Han}{2,6}…?$/u, key);
  }
});

test("one screen uses one term for a busy state, a finished wait and the thinking level", () => {
  for (const key of ["requests.preview.regenerating", "requests.preview.filing", "requests.row.regenerating", "requests.row.drafting", "requests.row.filing", "requests.row.settingType", "requests.row.closing", "requests.row.clearing", "requests.row.retrying"]) {
    assert.match(String(zhMessages[key]), /中…?$/u, key);
  }
  assert.equal(String(zhMessages["requests.preview.regenerating"]).replace("…", ""), zhMessages["requests.row.regenerating"]);
  for (const key of ["brief.wait.gap", "brief.wait.approval", "brief.wait.answer"]) {
    assert.match(String(zhMessages[key]), /^已等待/u, key);
  }
  assert.match(String(zhMessages["requests.compose.agentModelThinking"]), /思考强度 \{thinking\}/u);
  assert.equal(zhMessages["requests.compose.suggestedMark"], "· 建议");
});

test("one term per meaning on Runs and Agents: 挂起 is a hold only, 获准 is not used for admission", () => {
  const text = (v: Message) => (typeof v === "string" ? v : Object.values(v).join(" "));
  for (const [key, value] of Object.entries(apm as Record<string, Message>)) {
    if (key.startsWith("runs.")) assert.doesNotMatch(text(value), /挂起/, `${key}: 挂起 means a hold, not a suspended run`);
    if (key.startsWith("runs.") || key.startsWith("agents.")) assert.doesNotMatch(text(value), /获准/, `${key}: 获准 reads as approved`);
  }
});

// The Live updates flow: no value names a workflow label (the label checks above have no entry for it),
// a webhook delivery is always 投递, and the Advanced switch is 高级选项.
test("settings.live values use one term for a webhook delivery and for Advanced", () => {
  const live = Object.entries(settings).filter(([key]) => key.startsWith("settings.live."));
  assert.ok(live.length >= 61, "the flow has 61 keys");
  for (const [key, value] of live) {
    assert.doesNotMatch(String(value), /递送|交付|发送|推送/, `${key}: use 投递 for a delivery`);
    if (/Advanced/.test(String(en.messages[key as keyof typeof en.messages]))) {
      if (key !== "settings.live.advanced") assert.match(String(value), /高级选项/, `${key}: use 高级选项`);
    }
  }
});

// The English keys of the board client: all of them, minus the shared `kit.*` keys that the board server and engine own.
const sharedKeys = new Set(Object.keys(sharedEn.messages));
const clientKeys = Object.keys(en.messages).filter((k) => !sharedKeys.has(k));
const clientKeySet = new Set(clientKeys);
const partOf =(key: string): string[] => Object.keys(PARTS).filter((p) => PARTS[p].prefixes.some((x) => key.startsWith(x)));

test("each English client key belongs to exactly one part", () => {
  const segments = new Set(clientKeys.map((k) => k.split(".")[0] + "."));
  for (const segment of segments) {
    const owners = Object.keys(PARTS).filter((p) => PARTS[p].prefixes.includes(segment));
    assert.equal(owners.length, 1, `prefix ${segment} is in ${owners.length} parts`);
  }
  for (const key of clientKeys) assert.equal(partOf(key).length, 1, `key ${key} is in ${partOf(key).length} parts`);
});

test("no part has a key outside its prefixes or a key that English lacks", () => {
  for (const [name, part] of Object.entries(PARTS)) {
    for (const key of Object.keys(part.messages)) {
      assert.ok(clientKeySet.has(key), `${name}: key ${key} is not a client key of English`);
      assert.deepEqual(partOf(key), [name], `${name}: key ${key} is outside its prefixes`);
    }
  }
});

test("a shared kit key is not a client key, so a part that holds one fails check 2", () => {
  const shared = Object.keys(sharedEn.messages)[0];
  assert.ok(shared in en.messages, "the shared key is in the English catalog");
  assert.equal(clientKeySet.has(shared), false);
});

test("each part keeps the kept terms and the placeholders of English", () => {
  for (const [name, part] of Object.entries(PARTS)) assert.deepEqual(formProblems(`zh-CN/${name}`, part.messages, en.messages), [], name);
});

// The batch record of the audit. Each key group names the issues that reviewed it.
// Keep it in step with "Coverage record" in docs/development.md. A group is a client prefix, `kit` for the client keys
// `kit.<name>`, or `kit.<group>` for a shared group.
const batchCoverage: Record<string, number[]> = {
  settings: [2292, 2293, 2294],
  common: [2292],
  i18n: [2292],
  about: [2292],
  needsYou: [2295],
  review: [2296],
  supervisor: [2297],
  inFlight: [2296],
  merged: [2296],
  followUp: [2297],
  tasks: [2288],
  brief: [2289],
  requests: [2289],
  engine: [2298],
  runs: [2299],
  agents: [2299],
  stats: [2291],
  shell: [2290],
  sidebar: [2290],
  docs: [2290],
  board: [2290],
  kept: [2290],
  kit: [2290],
  "kit.decision": [2300],
  "kit.followUpMissing": [2492],
  "kit.panel": [2301],
  "kit.cards": [2302],
  "kit.waiting": [2302],
  "kit.forYou": [2302],
  "kit.notify": [2302],
  "kit.server": [2302],
  "kit.sample": [2302],
};
const groupOf = (key: string): string => {
  const [first, second, third] = key.split(".");
  return first === "kit" && third !== undefined ? `${first}.${second}` : first;
};

test("each key group of the board has a batch record", () => {
  const groups = new Set([...Object.keys(en.messages), ...Object.keys(sharedEn.messages)].map(groupOf));
  for (const group of groups) assert.ok(batchCoverage[group]?.length, `${group}: add it to batchCoverage and to the coverage record in docs/development.md`);
  for (const group of Object.keys(batchCoverage)) assert.ok(groups.has(group), `${group}: no key has this group`);
});

test("no zh-CN value on the board uses 搁置 or 配置档案", () => {
  for (const [key, message] of Object.entries(zhMessages)) {
    const forms = typeof message === "string" ? [message] : Object.values(message ?? {});
    for (const form of forms) {
      assert.doesNotMatch(form, /搁置/, `${key}: a hold reads 挂起`);
      assert.doesNotMatch(form, /配置档案/, `${key}: a profile reads 配置档`);
    }
  }
});

test("no active profile reads 没有活动配置档 in every view", () => {
  for (const key of ["engine.providers.noActiveProfile", "followUp.noProfile", "settings.apm.noProfile", "settings.apm.noProfileNote", "settings.notifications.noProfile"]) {
    assert.match(String(zhMessages[key]), /^没有活动配置档/, key);
  }
});

test("the sidebar engine tile uses the engine state words 已启用 and 已停用", () => {
  assert.equal(zhMessages["sidebar.engine.off"], "已停用");
  assert.equal(zhMessages["sidebar.engine.on"], "已启用");
  assert.match(String(zhMessages["sidebar.engine.someOn"]), /已启用$/);
});

test("zh-CN Review sheet, snapshot notes, load error and listed strings read naturally", () => {
  const zh = createI18n([en, zhCN]);
  zh.setLanguage("zh-CN");
  const enI18n = createI18n([en, zhCN]);
  enI18n.setLanguage("en");

  // AC-1: listed strings have no bare worker/broker, dangling pronouns, extra spaces, or ASCII commas.
  const listedKeys = [
    "followUp.noProfile",
    "needsYou.decision.worker",
    "needsYou.decision.allows",
    "needsYou.decision.allowsResume",
    "needsYou.decision.allowsRun",
    "needsYou.decision.brokerDenied",
    "inFlight.fact.clearsWhen",
    "review.rec.recommends",
    "settings.apm.active",
    "settings.about.landInNote",
  ] as const;
  for (const key of listedKeys) {
    const val = String(zhMessages[key]);
    assert.doesNotMatch(val, /\b(worker|broker)\b/i, key);
    assert.doesNotMatch(val, /需要一个|这些/, key);
  }
  assert.equal(recAttribution("supervisor", zh.t), "监督者推荐");
  assert.equal(zh.t("settings.apm.active"), "当前");
  assert.equal(zh.t("settings.apm.diffA11y"), "将当前配置档与另一个比较");
  assert.equal(zh.t("settings.apm.suggest"), "建议将当前配置档作为模板");
  assert.equal("needsYou.decision.asks" in zhMessages, false);
  assert.equal(zh.t("inFlight.fact.clearsWhen", { clears: "the checks finish" }), "解除条件：the checks finish");
  const allowsZh = allowsText({ pattern: "git push", run: "resume" }, zh.t);
  assert.ok(allowsZh && !allowsZh.includes(","));
  assert.doesNotMatch(allowsZh, /此答复启动的那次运行/);

  // AC-2: load error has space before PR and no "。 · " double punctuation; English is unchanged.
  const loadZh = zh.t("kit.loadFailed", { what: zh.t("review.loadWhat") });
  assert.equal(loadZh, "无法加载 PR");
  assert.equal(`${bannerLead(loadZh, "GitHub returned 502")} · GitHub returned 502`, "无法加载 PR · GitHub returned 502");
  assert.equal(`${bannerLead("无法从 o/r 加载 PR。", "GitHub returned 502")} · GitHub returned 502`, "无法从 o/r 加载 PR · GitHub returned 502");
  const loadEn = enI18n.t("kit.loadFailed", { what: enI18n.t("review.loadWhat") });
  assert.equal(`${bannerLead(loadEn, "GitHub returned 502")} · GitHub returned 502`, "Couldn't load pull requests · GitHub returned 502");

  // AC-3: snapshot notes and Review sheet meta render Chinese ages.
  const now = Date.parse("2026-12-04T12:00:00Z");
  const fourMinAgo = new Date(now - 4 * 60_000).toISOString();
  const twoWeeksAgo = new Date(now - 15 * 1440 * 60_000).toISOString();
  const tasksSnap = zh.t("tasks.snapshot.note", { age: age(fourMinAgo, now, zh.t) });
  const reviewSnap = zh.t("review.snapshot.note", { age: age(fourMinAgo, now, zh.t) });
  const sheetMeta = zh.t("review.sheet.meta", { author: "alice", age: age(twoWeeksAgo, now, zh.t) });
  assert.match(tasksSnap, /4 分钟前/);
  assert.doesNotMatch(tasksSnap, /\b4m\b/);
  assert.match(reviewSnap, /4 分钟前/);
  assert.doesNotMatch(reviewSnap, /\b4m\b/);
  assert.match(sheetMeta, /2 周前/);
  assert.doesNotMatch(sheetMeta, /\b2w\b/);

  // AC-4: Review sheet stats and check results localize in zh-CN while English stays byte-identical.
  const parsed = prSummary.output.parse({
    headSha: "abc5100",
    stats: { additions: 412, deletions: 96, changedFiles: 14 },
    checks: [
      { name: "build", state: "success" },
      { name: "lint", state: "failure" },
      { name: "custom", state: "mystery" },
    ],
    files: ["a.ts"],
    verdict: null,
    body: "",
  });
  assert.equal(formatSummaryStats(parsed.stats, zh.t), "+412 −96 · 14 个文件");
  assert.equal(formatSummaryStats(parsed.stats, enI18n.t), "+412 −96 · 14 files");
  assert.equal(formatSummaryStats({ additions: 1, deletions: 0, changedFiles: 1 }, enI18n.t), "+1 −0 · 1 file");
  assert.equal(formatSummaryCheck(parsed.checks[0], zh.t), "build：通过");
  assert.equal(formatSummaryCheck(parsed.checks[1], zh.t), "lint：失败");
  assert.equal(formatSummaryCheck(parsed.checks[2], zh.t), "custom：mystery");
  assert.equal(formatSummaryCheck(parsed.checks[0], enI18n.t), "build: success");
  assert.equal(formatSummaryCheck(parsed.checks[2], enI18n.t), "custom: mystery");
});

test("each complete part has every English client key of its prefixes", () => {
  for (const name of complete) {
    const have = PARTS[name].messages;
    const missing = clientKeys.filter((k) => partOf(k)[0] === name && !(k in have));
    assert.deepEqual(missing, [], `${name} lacks keys`);
  }
});

test("each complete part has no extra key, and a plural English key has a value with only the other form", () => {
  for (const name of complete) {
    const have = PARTS[name].messages as Record<string, Message>;
    assert.equal(Object.keys(have).length, clientKeys.filter((k) => partOf(k)[0] === name).length, `${name}: key count`);
    for (const [key, value] of Object.entries(have)) {
      if (typeof value !== "string") assert.deepEqual(Object.keys(value), ["other"], `${name}: ${key}`);
    }
    for (const key of clientKeys) {
      const source = (en.messages as Record<string, Message>)[key];
      if (partOf(key)[0] !== name || typeof source === "string") continue;
      const value = have[key];
      assert.equal(typeof value, "object", `${name}: plural key ${key} is not an object`);
      assert.deepEqual(Object.keys(value as object), ["other"], `${name}: plural key ${key}`);
    }
  }
});
