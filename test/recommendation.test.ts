import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createI18n, t, type Catalog } from "../client/i18n/index.ts";
import { mergeSharedCatalogs } from "../client/i18n/catalogs/index.ts";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { allowsText, choiceBubbleA11y, choiceBubbleAria, choiceDecideInput, choiceLetters, clearsNote, decisionFactLines, decisionQuestion, decisionTitleText, displayOptionLabel, groupDecisionOptions, orderEngineOptions, questionOptionA11y, recAttribution, usesChoiceBubbles } from "../client/recommendation.ts";
import sharedEn from "../shared/i18n/catalogs/en.mjs";
import sharedZhCN from "../shared/i18n/catalogs/zh-CN.mjs";
import { decisionSchema } from "../shared/panel.ts";

test("decisionFactLines: no line without a proposal or when the proposal equals the original", () => {
  assert.deepEqual(decisionFactLines(null, "en", t), []);
  assert.deepEqual(decisionFactLines({ original: "claude/sonnet", proposed: null, quota: "claude available" }, "en", t), []);
  assert.deepEqual(decisionFactLines({ original: "claude/sonnet", proposed: "claude/sonnet", quota: "claude available" }, "en", t), []);
});

test("decisionFactLines: a model id shows on a board of any language, a list of ids with the localized joiner", () => {
  const facts = { original: "agy:gemini", proposed: "claude/sonnet or codex", quota: null };
  assert.deepEqual(decisionFactLines(facts, "en", t), ["original agy:gemini", "proposed claude/sonnet or codex"]);
  const zh = createI18n(CATALOGS);
  zh.setLanguage("zh-CN");
  assert.deepEqual(decisionFactLines(facts, "zh-CN", zh.t), ["原值 agy:gemini", "建议值 claude/sonnet 或 codex"]);
});

test("decisionFactLines: engine prose shows on an English board and its line is left out on another language", () => {
  const facts = { original: "the profile's choice when the run starts", proposed: "claude", quota: "codex available" };
  assert.deepEqual(decisionFactLines(facts, "en", t), ["original the profile's choice when the run starts", "proposed claude", "quota codex available"]);
  assert.deepEqual(decisionFactLines(facts, "zh-CN", t), ["proposed claude"]);
  assert.deepEqual(decisionFactLines(facts, "en-GB", t), ["original the profile's choice when the run starts", "proposed claude", "quota codex available"]);
});

test("DecisionCard renders choices as pressable bubbles and one aligned action row with danger last and no Info icon", () => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  const bubbles = readFileSync(new URL("../client/ChoiceBubbles.tsx", import.meta.url), "utf8");
  const kit = readFileSync(new URL("../client/kit.tsx", import.meta.url), "utf8");
  assert.match(src, /<ChoiceBubbles\s+choices=\{choices\}\s+marked=\{marked\}\s+labelOf=\{optionLabel\}\s+effectOf=\{renderedEffect\}\s+a11yOf=\{\(o\) => answerA11y\(o, marked\?\.option === o\.id\)\}\s+titleOf=\{renderedEffect\}\s+disabled=\{\(o\) => p\.locked \|\| !!busy \|\| \(ruleGap && !ruleGapDecideInput\(d, o\.id, patternDraft\)\)\}\s+onPress=\{answer\}/);
  assert.match(bubbles, /accessibilityRole=\{aria\.role\}/);
  assert.match(bubbles, /accessibilityLabel=\{label\}/);
  assert.match(bubbles, /accessibilityState=\{aria\.state\}/);
  assert.match(bubbles, /choiceBubbleA11y\(a11yOf\(o\), isMarked \? marked : null, o\.pros, o\.cons, t\)/);
  assert.match(bubbles, /choiceBubbleAria\(isSelected, multiSelect\)/);
  assert.doesNotMatch(src, /renderOptions|optionBody|decisionOptionParts/);
  assert.doesNotMatch(src, /<Meta text="Workflow" \/>/);
  // Engine options sit in the one action row as quiet buttons with no toggle and no Info icon, ordered with danger last.
  assert.doesNotMatch(src, /openMenu|setOpenMenu|openInfo|showActions|hideActions|whatDoes|yoursOnly|name="Info"|icon="Info"/);
  assert.match(src, /orderEngineOptions\(\[\.\.\.workflow\.filter/);
  assert.match(src, /<Btn key=\{o\.id\} kind="quiet" tone=\{confirms \? "danger" : undefined\} label=\{optionLabel\(o\)\} a11y=\{answerA11y\(o, recommendedWorkflow\?\.id === o\.id\)\} title=\{renderedEffect\(o\)\}/);
  assert.match(src, /<RecommendedMark rec=\{marked\} marked option=\{optionLabel\(recommendedWorkflow\)\} \/>/);
  // A tap on Give up or Close arms the confirm block above the action row and hides the engine buttons while trailing controls stay.
  assert.match(src, /\{armedOption \? confirmBlock\(armedOption\) : null\}/);
  assert.match(src, /\{armedOption \? null : engineOptions\.map\(engineButton\)\}/);
  assert.match(src, /<CardActions primary=\{primaryActions\} details=\{detailsBtn\} chat=\{chatBtn\} discuss=\{discussBtn\} \/>/);
  assert.match(src, /<View accessibilityLiveRegion="polite" style=\{\{ gap: space\[2\] \}\}>\s*<Text[^>]*>\{renderedEffect\(o\)\}/, "the confirm block is a live region");
  assert.match(src, /const disarm = \(\) => \{ confirmDrop\.clear\(\); confirmClose\.clear\(\); \};\s*const answer = \(o: DecisionOption\) => \{[^]*?disarm\(\);/, "an answer drops an armed confirm");
  assert.match(src, /refocusIfLost\(label, \(globalThis as \{ document\?: FocusDoc \}\)\.document, cssEscaper\(globalThis\)\)\?\.focus\(\)/, "focus moves to Cancel on arming and back to the option on disarming");
  assert.match(src, /armedOption \? cancelConfirmA11y\(armedOption\) : answerA11y\(before!/);
  assert.match(src, /<Btn kind="danger" label=\{t\("needsYou\.decision\.confirm"\)\}/);
  // The trailing controls sit in CardActions in fixed order: Details, Open chat, Start discussion.
  assert.match(readFileSync(new URL("../client/CardDiscussButton.tsx", import.meta.url), "utf8"), /icon=\{DISCUSS_ICON\}/);
  assert.match(src, /icon="SquareArrowOutUpRight"/);
  assert.match(src, /\{details\}\s*\{chat\}\s*\{discuss\}/);
  assert.match(src, /const answerA11y = \(o: DecisionOption, recommended = false, shown = optionLabel\(o\)\) => withOwner\(o, t\(recommended \? "needsYou\.decision\.answerRecA11y" : "needsYou\.decision\.answerA11y"/);
  assert.match(src, /needsYou\.decision\.onlyYouA11y/);
  assert.match(kit, /title=\{p\.title\}/);
  assert.match(src, /const t = useT\(\)/);
  assert.match(src, /decisionQuestion\(d, t\.message\)/);
  assert.match(src, /t\.message\(o\.labelMsg, o\.label\)/);
  assert.match(src, /t\.message\(o\.effectMsg, o\.effect\)/);
  assert.match(kit, /aria-expanded=\{p\.expanded\} accessibilityState=\{p\.expanded === undefined \? undefined : \{ expanded: p\.expanded \}\}/);
});

test("attribution names the supervisor, another role, or nobody", () => {
  assert.equal(recAttribution("supervisor", t), "Supervisor recommends");
  assert.equal(recAttribution("overseer-1", t), "Supervisor recommends");
  assert.equal(recAttribution("implementer", t), "Implementer recommends");
  assert.equal(recAttribution(null, t), "Recommended");
});

test("the choice label carries the identifier only for an A to F id or a number id", () => {
  assert.equal(displayOptionLabel("C", "Move the design to #1206"), "C. Move the design to #1206");
  assert.equal(displayOptionLabel("A", "Patch in place"), "A. Patch in place");
  assert.equal(displayOptionLabel("2", "Add a migration"), "2. Add a migration");
  assert.equal(displayOptionLabel("alias", "Keep an alias"), "Keep an alias");
  assert.equal(displayOptionLabel("reply", "None of these — Reply"), "None of these — Reply");
  assert.equal(displayOptionLabel("close", "Close issue as not planned"), "Close issue as not planned");
  assert.equal(displayOptionLabel("g", "Lowercase is not an identifier"), "Lowercase is not an identifier");
});

test("grouping keeps comparable choices open and parks workflow controls and the close option apart", () => {
  const options = [
    { id: "A", label: "Patch in place", effect: "updates the handler" },
    { id: "B", label: "Add a migration", effect: "backfills old records" },
    { id: "reply", label: "None of these — Reply", effect: "posts the note" },
    { id: "block", label: "Block (park)", effect: "parks the issue" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  const grouped = groupDecisionOptions(options, "B");
  assert.deepEqual(grouped.choices.map((o) => o.id), ["A", "B"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["reply", "block"]);
  assert.equal(grouped.closeOption?.id, "close");
  assert.equal(grouped.primary?.id, "B");
});

test("the primary choice is the recommendation when it names one, else the first choice, never close", () => {
  const options = [
    { id: "alias", label: "Keep an alias", effect: "the old name stays" },
    { id: "reply", label: "Reply", effect: "posts the note" },
    { id: "drop", label: "Give up", effect: "gives up" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  assert.equal(groupDecisionOptions(options, null).primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "reply").primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "close").primary?.id, "alias");
  assert.equal(groupDecisionOptions(options, "gone").primary?.id, "alias");
});

test("a stalled card keeps Retry as its choice and parks Park it apart", () => {
  const options = [
    { id: "retry", label: "Retry", effect: "tries again" },
    { id: "hold", label: "Park it", effect: "pauses #71 so nothing runs on it until you release it (or until a chosen signal fires)" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices.map((o) => o.id), ["retry"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["hold"]);
  assert.equal(grouped.closeOption, null);
  assert.equal(grouped.primary?.id, "retry");
});

test("usesChoiceBubbles: every decision kind with at least one choice uses bubbles, and no card without choices does", () => {
  for (const kind of ["ask", "quota", "quota-handoff", "stalled", "rule-gap", "host-fault", "implementer-handoff"]) {
    assert.equal(usesChoiceBubbles({ kind }, [{ id: "A" }]), true, `${kind} with choices`);
    assert.equal(usesChoiceBubbles({ kind }, []), false, `${kind} without choices`);
  }
});

test("choiceLetters: unique A to F ids keep their letters; any other record gets letters in display order", () => {
  const map = (ids: string[]) => [...choiceLetters(ids.map((id) => ({ id })))];
  assert.deepEqual(map(["A", "B", "C"]), [["A", "A"], ["B", "B"], ["C", "C"]]);
  assert.deepEqual(map(["B", "D"]), [["B", "B"], ["D", "D"]], "a gap in the letters is kept: the letter is the id the report uses");
  assert.deepEqual(map(["1", "2", "3"]), [["1", "A"], ["2", "B"], ["3", "C"]]);
  assert.deepEqual(map(["alias", "agent-7"]), [["alias", "A"], ["agent-7", "B"]]);
  assert.deepEqual(map(["A", "G"]), [["A", "A"], ["G", "B"]], "one id outside A to F makes the whole record display letters");
  const six = map(["A", "B", "C", "D", "E", "F"]);
  assert.deepEqual(six.map(([, l]) => l), ["A", "B", "C", "D", "E", "F"]);
  const many = [...choiceLetters(Array.from({ length: 30 }, (_, i) => ({ id: `opt-${i}` })))].map(([, l]) => l);
  assert.equal(new Set(many).size, 30, "every label is unique after Z");
  assert.equal(many[25], "Z");
  assert.equal(many[26], "27");
});

test("choiceDecideInput: the original id always, the trimmed note only from the note field", () => {
  assert.deepEqual(choiceDecideInput("alias", "  keep it  ", true), { option: "alias", note: "keep it" });
  assert.deepEqual(choiceDecideInput("alias", "   ", true), { option: "alias" });
  assert.deepEqual(choiceDecideInput("alias", "", true), { option: "alias" });
  assert.deepEqual(choiceDecideInput("alias", "a reply that is not a note", false), { option: "alias" });
  assert.deepEqual(choiceDecideInput("3", "x", true), { option: "3", note: "x" }, "a number id goes as it is, never as its display letter");
});

test("clearsNote: a sent answer from the note field clears it; a refused one or another field keeps it", () => {
  assert.equal(clearsNote(true, true), true);
  assert.equal(clearsNote(false, true), false, "a refusal keeps the note");
  assert.equal(clearsNote(true, false), false, "a reply draft is not the note");
});

test("orderEngineOptions puts drop and close last regardless of their position in the record", () => {
  const safe = [{ id: "block" }, { id: "mine" }, { id: "hold" }];
  const drop = { id: "drop" };
  const close = { id: "close" };
  // Place drop and close at every possible index pair in the record.
  for (let dIdx = 0; dIdx <= safe.length; dIdx++) {
    for (let cIdx = 0; cIdx <= safe.length + 1; cIdx++) {
      const list = [...safe];
      list.splice(dIdx, 0, drop);
      list.splice(cIdx, 0, close);
      assert.deepEqual(
        orderEngineOptions(list).map((o) => o.id),
        ["block", "mine", "hold", "drop", "close"],
        `drop at ${dIdx}, close at ${cIdx}`,
      );
    }
  }
  assert.deepEqual(orderEngineOptions([close, { id: "hold" }]).map((o) => o.id), ["hold", "close"]);
  assert.deepEqual(orderEngineOptions([drop, { id: "park" }]).map((o) => o.id), ["park", "drop"]);
});

test("questionOptionA11y appends non-empty option descriptions and leaves plain options unchanged", () => {
  assert.equal(
    questionOptionA11y("Select Patch in place for Which rollout?", "Update the existing handler directly"),
    "Select Patch in place for Which rollout?: Update the existing handler directly",
  );
  assert.equal(questionOptionA11y("Select 8080 for Which port?", ""), "Select 8080 for Which port?");
  assert.equal(questionOptionA11y("Select 8080 for Which port?", "   "), "Select 8080 for Which port?");
  assert.equal(questionOptionA11y("Select 8080 for Which port?", null), "Select 8080 for Which port?");
});

test("choiceBubbleA11y includes recommendation attribution, reason, pros, and cons in the accessible label", () => {
  const rec = { option: "A", why: "one store removes the drift risk", by: "supervisor", at: "2026-12-25T00:00:00Z" };
  assert.equal(
    choiceBubbleA11y("Answer d-1: A. Keep the new store (recommended), removes the old store", rec, ["one source of truth"], ["touches six files"], t),
    "Answer d-1: A. Keep the new store (recommended), removes the old store. Supervisor recommends: one store removes the drift risk. Pro: one source of truth. Con: touches six files",
  );
  assert.equal(choiceBubbleA11y("Answer d-1: B. Keep both, copies theme", null, undefined, undefined, t), "Answer d-1: B. Keep both, copies theme");
});

test("choiceBubbleAria pairs checkbox and radio roles with checked state and keeps button stateless", () => {
  assert.deepEqual(choiceBubbleAria(undefined, false), { role: "button", state: undefined });
  assert.deepEqual(choiceBubbleAria(undefined, true), { role: "button", state: undefined });
  assert.deepEqual(choiceBubbleAria(true, true), { role: "checkbox", state: { checked: true } });
  assert.deepEqual(choiceBubbleAria(false, true), { role: "checkbox", state: { checked: false } });
  assert.deepEqual(choiceBubbleAria(true, false), { role: "radio", state: { checked: true } });
  assert.deepEqual(choiceBubbleAria(false, false), { role: "radio", state: { checked: false } });
});

test("DecisionCard uses pressable bubbles with no letter row, rule-gap Allow gate, Add note on asks only and one Reply other", () => {
  const src = readFileSync(new URL("../client/NeedsYou.tsx", import.meta.url), "utf8");
  assert.match(src, /const bubbles = usesChoiceBubbles\(d, choices\)/);
  assert.doesNotMatch(src, /label=\{letters\.get\(o\.id\)/, "letter button row is removed");
  assert.match(src, /disabled=\{\(o\) => p\.locked \|\| !!busy \|\| \(ruleGap && !ruleGapDecideInput\(d, o\.id, patternDraft\)\)\}/, "rule-gap Allow bubble is gated while the pattern is blank");
  assert.match(src, /a11y=\{answerA11y\(replyOption, recommendedWorkflow === replyOption, t\("needsYou\.decision\.replyOther"\)\)\}/, "the name of Reply other contains its visible text");
  assert.match(src, /\.then\(\(ok\) => \{\s*if \(clearsNote\(ok, noteOnly\)\)/, "the note clears only after a sent answer");
  assert.match(src, /if \(!noteOnly\) setNote\(""\);\s*return setNoteFor\(\{ key, option: o\.id \}\)/, "Reply other keeps the typed note as the start of the reply");
  assert.match(src, /decide\(\{ repo, id: d\.id, \.\.\.choiceDecideInput\(o\.id, note, noteOnly\) \}\)/, "the RPC carries the option id, never the letter");
  assert.match(src, /label=\{t\("needsYou\.decision\.replyOther"\)\}/);
  assert.equal(src.match(/needsYou\.decision\.addNote"/g)?.length, 1, "one Add note control");
  assert.match(src, /\{bubbles && d\.kind === "ask" \? \(\s*<Btn kind="quiet" icon="MessageSquare" label=\{t\("needsYou\.decision\.addNote"\)\}/, "Add note shows only on a worker ask");
  assert.doesNotMatch(src, /addNoteFor|optionalNote\(/, "no per-option note icon");
  assert.match(src, /!\(bubbles && o\.id === "reply"\)/, "Reply moves into the action row once");
  assert.match(src, /useSupervisorRow\(p\.status && noteShownByMark \? \{ \.\.\.p\.status, note: null \} : p\.status\)/, "the status tag drops a note that the mark shows");
  assert.match(src, /\{marked && recommendedWorkflow && recommendedWorkflow !== replyOption \? <RecommendedMark/, "a recommended Reply other shows its mark once, not again below");
});

test("a card with workflow options only has no primary choice", () => {
  const options = [
    { id: "reply", label: "Reply", effect: "posts the note" },
    { id: "block", label: "Block (park)", effect: "parks the issue" },
    { id: "close", label: "Close issue as not planned", effect: "closes everything" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices, []);
  assert.equal(grouped.primary, null);
  assert.equal(grouped.closeOption?.id, "close");
});

test("an old record without pros, cons, or a reason still groups and renders its effect only", () => {
  const options = [
    { id: "alias", label: "Keep an alias", effect: "the old name stays" },
    { id: "drop", label: "Give up", effect: "gives up" },
  ];
  const grouped = groupDecisionOptions(options, null);
  assert.deepEqual(grouped.choices.map((o) => o.id), ["alias"]);
  assert.deepEqual(grouped.workflow.map((o) => o.id), ["drop"]);
  assert.equal(grouped.closeOption, null);
  assert.equal(grouped.primary?.id, "alias");
});

test("decisionSchema accepts optional message fields and old records without them; helpers render messages or fall back to English", () => {
  const enCat: Catalog = { meta: { tag: "en", name: "English" }, messages: {} };
  const zhCat: Catalog = { meta: { tag: "zh-CN", name: "简体中文" }, messages: {} };
  const i18n = createI18n(mergeSharedCatalogs([enCat, zhCat], [sharedEn, sharedZhCN]));

  const withMsgs = decisionSchema.parse({
    id: "d-1", kind: "stalled", title: "Fix startup",
    question: "The implementer stopped: ended without a report.\nLast answer refused: bad note",
    questionMsg: { key: "kit.decision.stalled.question", vars: { who: "The implementer", reason: "ended without a report" } },
    refused: "bad note",
    facts: null, ref: { issue: 71, pr: null }, run: "r1", at: "2026-12-25T00:00:00Z", maintainerOnly: false, recommendation: null,
    options: [
      {
        id: "retry", label: "Retry", labelMsg: { key: "kit.decision.option.retry.label" },
        effect: "resumes the current session for #71 to try again",
        effectMsg: { key: "kit.decision.stalled.retryResume.effect", vars: { issue: 71 } },
      },
      {
        id: "A", label: "Keep agent wording", effect: "agent effect stays verbatim",
      },
    ],
  });

  // Old record with no *Msg fields parses cleanly and renders English fallback.
  const oldRecord = decisionSchema.parse({
    id: "d-old", kind: "stalled", title: "Old card",
    question: "The implementer stopped: old error.",
    facts: null, ref: { issue: 10, pr: null }, run: null, at: "2026-12-25T00:00:00Z", maintainerOnly: false, recommendation: null,
    options: [
      { id: "retry", label: "Retry", effect: "tries again" },
      { id: "hold", label: "Park it", effect: "pauses #10" },
    ],
  });

  // English rendering matches stored English text (with refusal line stripped from question).
  assert.equal(decisionQuestion(withMsgs, i18n.t.message), "The implementer stopped: ended without a report.");
  assert.equal(decisionTitleText(withMsgs, i18n.t.message), "Fix startup");
  assert.equal(displayOptionLabel(withMsgs.options[0].id, i18n.t.message(withMsgs.options[0].labelMsg, withMsgs.options[0].label)), "Retry");
  assert.equal(i18n.t.message(withMsgs.options[0].effectMsg, withMsgs.options[0].effect), "resumes the current session for #71 to try again");

  // Switching to zh-CN translates engine messages while leaving agent option and old record in English.
  i18n.setLanguage("zh-CN");
  assert.equal(decisionQuestion(withMsgs, i18n.t.message), "The implementer 已停止：ended without a report。");
  assert.equal(displayOptionLabel(withMsgs.options[0].id, i18n.t.message(withMsgs.options[0].labelMsg, withMsgs.options[0].label)), "重试");
  assert.equal(i18n.t.message(withMsgs.options[0].effectMsg, withMsgs.options[0].effect), "恢复 #71 的当前会话并重试");
  assert.equal(displayOptionLabel(withMsgs.options[1].id, i18n.t.message(withMsgs.options[1].labelMsg, withMsgs.options[1].label)), "A. Keep agent wording");
  assert.equal(i18n.t.message(withMsgs.options[1].effectMsg, withMsgs.options[1].effect), "agent effect stays verbatim");

  assert.equal(decisionQuestion(oldRecord, i18n.t.message), "The implementer stopped: old error.");
  assert.equal(decisionTitleText(oldRecord, i18n.t.message), "Old card");
  assert.equal(i18n.t.message(oldRecord.options[0].labelMsg, oldRecord.options[0].label), "Retry");
  assert.equal(i18n.t.message(oldRecord.options[0].effectMsg, oldRecord.options[0].effect), "tries again");
});

test("allowsText gives the full pattern and the scope before the answer, and nothing for an option with no allows", () => {
  const long = "npm view puppeteer --registry https://example.dev/a/very/long/path/that/must/not/be/cut/anywhere version";
  assert.equal(allowsText(undefined, t), null);
  assert.equal(allowsText({ pattern: long, run: "resume" }, t), `Allows: ${long}, for the run this answer starts, until it ends or 24 hours pass`);
  assert.equal(allowsText({ pattern: "npm test", run: "r-7" }, t), "Allows: npm test, for run r-7, until it ends or 24 hours pass");
  const parsed = decisionSchema.parse({ id: "d-1", kind: "ask", question: "q", options: [{ id: "A", label: "Yes", effect: "go", allows: { pattern: "npm test", run: "resume" } }], ref: null, at: "2026-12-06T10:00:00Z" });
  assert.deepEqual(parsed.options[0].allows, { pattern: "npm test", run: "resume" });
});
