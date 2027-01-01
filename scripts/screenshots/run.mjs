// npm run screenshots [-- --out <dir> --views tasks,reviews,agents,sidebar --states live,history --themes light,dark --sizes wide,phone --ref origin/main --lang zh-CN --motion reduce --frames press,view,sheet,move,follow-up-report,count,settings,agents,day-change,flip,in-flight-details --to Stats --from "For you"]
// Renders client/ (the real ApmScreen on react-native-web, fixture data, no Paseo) in the installed Chrome and writes one
// PNG per view, size and theme to <dir> (default .apm/tmp/shots), named <view>-<size>-<theme>.png. With --ref <git ref> the
// client and shared code come from that commit (for the Before images) and this checkout's script and fixtures render it.
// --lang <tag> sets the board language before the render (canonical BCP 47 tag, e.g. zh-CN) for both the main harness and agents.html.
// The agents page (--views agents, --frames agents) is built from the ref's own client, shared, harness, fixtures and shims.
// Views: tasks, reviews, in-flight (For you › In flight), recently-merged (For you › Recently merged), apm, stats, docs, stats-checkout (Stats with the checkout editor open), apm-config (the APM configuration page), settings, settings-about, settings-live (the Live updates flow), settings-notifications (the notifications page), request (the New request sheet), review-sheet*, agents-sheet (the agents list of a card), agent-profile (one agent's profile from that list), agents, sidebar.
// --check links (with --views reviews) focuses the first Recently merged title link, presses Enter and clicks it; each action must make exactly one openExternalUrl call with the PR URL, or the run fails.
// --motion reduce opens every page with the system "reduce motion" setting on (Playwright reducedMotion, the media query the client's
// useReduceMotion reads), so translate and scale must land at once and only fades remain. Without it motion is as shipped.
// --frames press,view,sheet,move,count records one interaction as a numbered frame sequence instead of one picture per view:
// <name>-<size>-<theme>-<NN>.png every ~40 ms, with frames.json (the time of each frame in ms from the start of the action). press holds
// a button down and lets go, view switches to the tab --to names (default Stats) from the tab --from names (default For you), settings opens the gear pane, sheet opens and closes New request, follow-up-report opens the follow-up list and its report (the `follow-ups` scenario), follow-up-add opens the Add follow-up sheet and then the report of an item with no report, move moves card 43 from Ready to In progress
// through the Move sheet (MOVE_FRAME in move-frame.mjs; the run fails when the card does not get there), count answers a decision so the Reviews count changes, agents types issue 219 in the Agents footer's
// Issue history and opens its task brief (agents-<size>-NN.png: the line has one theme, so the name has none). The sheet frames show the screenshot stand-in, not
// the Paseo host sheet.
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { ignore } from "../../shared/ignore.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { missingHarnessMessage, parseAgentStates, resolveAgentStates } from "./ref-agents.mjs";
import { i18nStubPlugin, parseLangArg, patternFromTemplate, tabKeyFor, trPage as tr } from "./lang.mjs";
import { MOVE_FRAME } from "./move-frame.mjs";
import { readPage, waitForSettled } from "./settle.mjs";
import { launchBrowser } from "./launch.mjs";

// An Agents shot waits until every crate, lane, robot box, stamp and mark has stopped moving (only the robot bob differs).
const settle = (page) => waitForSettled(() => page.evaluate(readPage));

// A click or scroll that only opens a view's extra state: when the control is not there, the shot shows the view as it is.
const optionalStep = (e) => ignore("optional UI step; the shot shows the view as it is when the control is missing", e);

/* global document, window */ // the --check-overflow function runs in the page
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const args = Object.fromEntries(argv.flatMap((a, i) => (a.startsWith("--") ? [[a.slice(2), argv[i + 1]]] : [])));
const list = (v, d) => (v ?? d).split(",").filter(Boolean);
const out = path.resolve(root, args.out ?? ".apm/tmp/shots");
const views = list(args.views, "tasks,reviews");
const themes = list(args.themes, "light,dark");
const sizes = { wide: { width: 1280, height: 800, compact: false }, phone: { width: 390, height: 844, compact: true },
  "phone-320": { width: 320, height: 640, compact: true }, "phone-360": { width: 360, height: 800, compact: true }, "phone-375": { width: 375, height: 812, compact: true },
  // Opt-in sizes for the review sheet: a wide window (not compact) whose dialog gets the width `sheet`, so the footer width alone decides its layout.
  "sheet-300": { width: 1280, height: 900, compact: false, sheet: 300 }, "sheet-375": { width: 1280, height: 900, compact: false, sheet: 375 }, "sheet-600": { width: 1280, height: 900, compact: false, sheet: 600 }, "sheet-720": { width: 1280, height: 900, compact: false, sheet: 720 } };
const wanted = list(args.sizes, "wide,phone");
// --height <px> renders taller than the default so a lower panel is in the picture; --open <text> clicks the first control whose
// accessible name contains the text (a row that opens a sheet), else the first element whose text is exactly it (a phone's
// column tab, "Blocked"), and the files get a -open suffix; "a > b" presses a, then b.
const height = args.height ? Number(args.height) : null;
const openText = args.open ?? null;
// --scroll-to Providers,Runtime scrolls to Providers or falls back to Runtime.
const scrollTargets = list(args["scroll-to"], "");
// --scenarios loading,login,empty,error,onboarding,signedout renders those states instead of the happy path (files are <scenario>-<view>-...).
const scenarios = list(args.scenarios, "");
// The agents view is the Agents tab container (agents-harness.tsx) on fake RPCs, one picture per --states entry (default
// all), named agents-<state>-<size>.png (the line has one theme of its own). It is a page of its own; the board's other
// views show the tab in their tab bar.
const AGENT_STATES = ["live", "engine", "warnings", "backoff", "crowded", "many", "empty", "loading", "error", "stale", "history", "history-invalid", "lite", "planned", "planned-shut"];
// With --ref the states are checked against the ref's own AGENT_STATES once its tree is extracted (see below).
let agentStates = views.includes("agents") ? list(args.states, AGENT_STATES.join(",")) : [];
const boardViews = views.filter((v) => v !== "agents" && v !== "sidebar");
const LABEL = { tasks: "Tasks", reviews: "For you", apm: "APM", stats: "Stats", docs: "Docs" };
const LABEL_KEY = { tasks: "shell.tab.tasks", reviews: "shell.tab.reviews", apm: "shell.tab.apm", stats: "shell.tab.stats", docs: "shell.tab.docs" };
// settings opens the gear; apm-config and stats-checkout open from the APM and Stats views. Before a ref that predates them,
// each falls back to where the same thing lived (the gear's APM pane, the Agent statistics group), so Before and After show one subject.
// in-flight, recently-merged: For you scrolled to that section (the base client has both). review-sheet: the sheet of the first PR to review; -confirm: after one press of Approve; -approved: right after confirming.
// -revise: the Revise message box with a message typed. -images: the sheet scrolled to its Images thumbnails (the strip loads an image only when it is on screen);
// -viewer: the image viewer open on the first image (`--open "Next image"` then shows the next one; the keys and the 100% button work in a real page).
const FRAMES = list(args.frames, "");
// The page states of the exit frames (agents-harness.tsx, ?then=).
const EXIT_STATE = { "exit-ship": "live&then=ship", "exit-plan": "planned-shut&then=plan" };
const MOTIONS = ["normal", "reduce"], FRAME_NAMES = ["press", "view", "sheet", "move", "move-sheet", "follow-up-report", "follow-up-add", "follow-up-edit", "count", "settings", "permissions", "agents", "exit-ship", "exit-plan", "day-change", "flip", "image-viewer", "in-flight-details", "machine-decisions"];
if (args.motion && !MOTIONS.includes(args.motion)) { console.error(`--motion takes ${MOTIONS.join(" or ")}, not "${args.motion}".`); process.exit(1); }
const parsedLang = parseLangArg(args);
if (!parsedLang.ok) { console.error(parsedLang.error); process.exit(1); }
const lang = parsedLang.lang;
const langParam = lang ? `&lang=${encodeURIComponent(lang)}` : "";
const badFrames = FRAMES.filter((n) => !FRAME_NAMES.includes(n));
if (badFrames.length) { console.error(`Unknown --frames ${badFrames.join(",")}; use ${FRAME_NAMES.join(",")}.`); process.exit(1); }
const reduce = args.motion === "reduce";
const SHEETS = ["review-sheet", "review-sheet-confirm", "review-sheet-approved", "review-sheet-revise", "review-sheet-images", "review-sheet-viewer"];
const PERMISSIONS = new Set(["settings-picker", "settings-permissions", "settings-details", "settings-add", "settings-edit", "settings-remove"]);
const SETTINGS = new Set(["settings", "settings-about", "settings-live", "settings-notifications", ...PERMISSIONS]);

// In a compact window the first PR card is far down the Needs you list: the PRs filter chip brings the PR cards up.
async function pickPrFilter(page, compact) {
  if (!compact) return;
  const chip = patternFromTemplate(await tr(page, "needsYou.filter.prs", "PRs"), {}, false);
  await page.getByRole("tab", { name: new RegExp(`^${chip.source}`) }).first().click({ timeout: 3000 }).catch(optionalStep);
  await page.waitForTimeout(300);
}

// For you sections below Needs you: the header text, and the control that opens the section when it is collapsed.
const SECTIONS = {
  // row: the accessible names of a first row's control, each [key, English fallback]; one of them must be on the page.
  "in-flight": { title: ["inFlight.title", "In flight"], expand: ["inFlight.expand", "Expand In flight"], collapse: ["inFlight.collapse", "Collapse In flight"],
    row: [["inFlight.row.openAgent", "Open the agent on PR #{pr}{title}"], ["inFlight.row.openReview", "Open review of PR #{pr}{title}"], ["inFlight.row.openGithub", "Open on GitHub PR #{pr}{title}"]] },
  "recently-merged": { title: ["merged.title", "Recently merged"], expand: ["merged.expand", "Expand Recently merged"], collapse: ["merged.collapse", "Collapse Recently merged"],
    row: [["merged.followUpA11y", "Add a follow-up for PR #{pr}"]] },
};

// The in-flight and recently-merged views, from a fresh page: For you, the section opened, its header at the top of the
// viewport. A section with no header or no collapse control fails the run: the picture would show another part of the page.
async function openForYouSection(page, failures, what, view) {
  const section = SECTIONS[view];
  await page.reload();
  await page.waitForTimeout(800);
  await page.getByText(await tr(page, LABEL_KEY.reviews, LABEL.reviews), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
  await page.waitForTimeout(400);
  const expand = page.getByRole("button", { name: await tr(page, ...section.expand), exact: true }).first();
  if (await expand.count()) { await expand.click({ timeout: 3000 }); await page.waitForTimeout(400); }
  const open = await page.getByRole("button", { name: await tr(page, ...section.collapse), exact: true }).first().waitFor({ timeout: 3000 }).then(() => true, () => false);
  const header = page.getByText(await tr(page, ...section.title), { exact: true }).first();
  if (!open || !(await header.count())) { failures.push(`${what}: the ${view} section is not on the page`); return; }
  // The first row: the section must hold at least one row, or the picture shows an empty frame.
  const rows = [];
  for (const [key, fallback] of section.row) rows.push(patternFromTemplate(await tr(page, key, fallback, { pr: "__NUM__", title: "__TITLE__" }), { __NUM__: "\\d+", __TITLE__: ".*" }, false).source);
  if (!(await page.getByRole("button", { name: new RegExp(rows.join("|")) }).first().count()) && !(await page.getByLabel(new RegExp(rows.join("|"))).first().count())) {
    failures.push(`${what}: the ${view} section has no row`);
    return;
  }
  await header.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
  await page.waitForTimeout(300);
}

// A review-sheet view that opened no sheet fails the run: the picture would show the page behind it.
async function requireDialog(page, failures, what) {
  const opened = await page.getByRole("dialog").first().waitFor({ timeout: 3000 }).then(() => true, () => false);
  if (!opened) failures.push(`${what}: the review sheet did not open`);
}

// The Images section of the open review sheet, scrolled to the middle of the sheet. A thumbnail loads only while it is on screen, so the view
// waits for the first one; review-sheet-viewer opens it. A missing section or thumbnail fails the run.
async function showImages(page, view, failures, what) {
  const heading = page.getByRole("heading", { name: await tr(page, "review.images.title", "Images"), exact: true }).first();
  if (!(await heading.waitFor({ timeout: 3000 }).then(() => true, () => false))) { failures.push(`${what}: the review sheet has no Images section`); return; }
  await heading.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const named = patternFromTemplate(await tr(page, "review.images.named", "Image __N__ of __C__: __CAP__", { n: "__N__", count: "__C__", caption: "__CAP__" }), { __N__: "\\d+", __C__: "\\d+", __CAP__: ".*" });
  const first = page.getByRole("button", { name: named }).first();
  if (!(await first.waitFor({ timeout: 4000 }).then(() => true, () => false))) { failures.push(`${what}: no thumbnail loaded`); return; }
  if (view === "review-sheet-viewer") { await first.click({ timeout: 3000 }); await page.waitForTimeout(800); }
}

async function setSheetWidth(page, width, what) {
  if (!width) return;
  const dialog = page.getByRole("dialog").first();
  await dialog.evaluate((el, w) => { el.style.width = `${w}px`; el.style.maxWidth = "none"; }, width).catch(optionalStep);
  await page.waitForTimeout(300);
  console.log(`dialog ${what}: ${Math.round((await dialog.boundingBox().catch(() => null))?.width ?? 0)}px`);
}

async function openSettings(page, view, scenario) {
  if (PERMISSIONS.has(view)) await page.reload();
  const settingsTitle = await tr(page, "settings.board.title", "Settings");
  // A previous About view left its page open; Back shows the Settings form again.
  await page.getByLabel(await tr(page, "settings.about.backA11y", "Back to Settings")).first().click({ timeout: 1000 }).catch(optionalStep);
  // The gear toggles: open Settings only when it is not open yet (a previous settings view left it open).
  if (!(await page.getByRole("heading", { name: settingsTitle, exact: true }).first().isVisible().catch(() => false))) {
    await page.getByLabel(settingsTitle, { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
    await page.waitForTimeout(300);
  }
  if (view === "settings-live") { await page.getByLabel(await tr(page, "settings.live.actionSetUpA11y", "Set up live updates")).first().click({ timeout: 3000 }); await page.waitForTimeout(400); }
  // A base without the notifications page keeps showing Settings, so Before and After share the entry point.
  if (view === "settings-notifications") {
    const notifRe = patternFromTemplate(await tr(page, "settings.board.openNotifications", "Open the notifications of __REPO__", { repo: "__REPO__" }), { __REPO__: ".+" });
    await page.getByLabel(notifRe).first().click({ timeout: 3000 }).catch(optionalStep);
    await page.waitForTimeout(600);
  }
  if (PERMISSIONS.has(view)) await openPermissions(page, view, scenario);
  if (view === "settings-about") { await page.getByLabel(await tr(page, "settings.board.aboutA11y", "Open About")).first().click({ timeout: 3000 }); await page.waitForTimeout(400); }
}

async function openPermissions(page, view, scenario) {
  const click = (name) => page.getByRole("button", { name, exact: true }).first().click({ timeout: 3000 });
  await click(await tr(page, "settings.apm.group.permissions", "Permissions"));
  await page.waitForTimeout(400);
  if (view !== "settings-picker") {
    if (scenario === "repos") await click("acme/docs-site");
    await page.waitForTimeout(600);
    if (view === "settings-details") await click("command npm test");
    if (view === "settings-add") await click(await tr(page, "settings.perm.add", "Add entry"));
    if (view === "settings-edit" || view === "settings-remove") {
      const action = view === "settings-edit" ? "edit" : "remove";
      await page.getByRole("button", { name: new RegExp(await tr(page, `settings.perm.${action}`, action), "i") }).first().click({ timeout: 3000 });
    }
    await page.waitForTimeout(500);
  }
}

const chrome = process.env.CHROME_PATH || ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => fs.existsSync(p));
if (!chrome) { console.error("No Chrome found: install Google Chrome or set CHROME_PATH."); process.exit(1); }

const failures = [];

// The agents-sheet and agent-profile views, from a fresh page: Tasks (on a phone its In progress column), then the agents list
// of the fixture issue card with 4 agents, from its `+2` chip on wide or its agent row on a phone. agent-profile then opens
// the first agent's profile from the list. A missing control fails the run.
async function openAgents(page, view, compact) {
  await page.reload();
  await page.waitForTimeout(800);
  await page.getByText(await tr(page, LABEL_KEY.tasks, LABEL.tasks), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
  await page.waitForTimeout(400);
  if (compact) { await page.getByText(await tr(page, "tasks.column.working", "In progress"), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep); await page.waitForTimeout(800); }
  const showAll = await tr(page, "agents.countShowAll", "4 agents on #44, show all", { count: 4, ref: "#44" });
  const onRef = await tr(page, "agents.onRef", "Agents on #44", { ref: "#44" });
  const openBtn = new RegExp(`^(${patternFromTemplate(showAll, {}, false).source}|${patternFromTemplate(onRef, {}, false).source}[:：].*|Agents on #44: .*)`);
  await page.getByRole("button", { name: openBtn }).first().click({ timeout: 3000 });
  await page.waitForTimeout(600);
  if (view !== "agent-profile") return;
  const profileRe = patternFromTemplate(await tr(page, "agents.profile.a11y", "Profile of __WHO__", { who: "__WHO__" }), { __WHO__: ".+" }, false);
  await page.getByRole("dialog").getByRole("button", { name: profileRe }).first().click({ timeout: 3000 });
  await page.waitForTimeout(600);
}

// The report-day switch (docs/board.md "Report day"): the host saves another time zone, so the report midnight moves and both
// views count from the new one. Two sequences: the rich sidebar (Today) and For you (Supervisor today).
// Files: day-change-<sidebar|reviews>-<size>-<theme>[-reduce]-NN.png, with -frames.json beside them.
async function recordDayChange(browser, tmp, part, size, theme) {
  const s = sizes[size];
  const sidebar = part === "sidebar";
  const sidebarWidth = s.compact ? 390 : 320;
  const width = sidebar ? sidebarWidth : s.width;
  const page = await browser.newPage({ viewport: { width, height: sidebar ? 260 : s.height }, deviceScaleFactor: 1, reducedMotion: reduce ? "reduce" : "no-preference" });
  page.on("pageerror", (e) => failures.push(e.stack || String(e)));
  await page.goto(`file://${path.join(tmp, "index.html")}?${sidebar ? `view=sidebar&width=${width}&` : ""}theme=${theme}${s.compact ? "&compact=1" : ""}&zone=Asia/Tokyo${langParam}`);
  await page.waitForTimeout(1200);
  if (!sidebar) {
    const title = await tr(page, "supervisor.day.title", "Supervisor today");
    await page.getByText(title, { exact: true }).first().scrollIntoViewIfNeeded({ timeout: 3000 });
  }
  const base = path.join(out, `day-change-${part}-${size}-${theme}${reduce ? "-reduce" : ""}`);
  const times = [];
  let t0 = 0, i = 0;
  const shoot = async (count) => {
    for (let k = 0; k < count; k++) {
      if (!t0) t0 = Date.now();
      times.push(Date.now() - t0);
      await page.screenshot({ path: `${base}-${String(i++).padStart(2, "0")}.png` });
      await page.waitForTimeout(25);
    }
  };
  await shoot(1);
  await page.evaluate("window.__setZone('America/Los_Angeles')");
  await shoot(30);
  fs.writeFileSync(`${base}-frames.json`, JSON.stringify(times));
  console.log(`${base}-NN.png (${i} frames)`);
  await page.close();
}

// One interaction as numbered frames. Each step is [action, number of frames to take after it]; the clock starts at the first action.
async function recordFrames(browser, tmp, name, size, theme) {
  if (name === "day-change") {
    for (const part of ["sidebar", "reviews"]) await recordDayChange(browser, tmp, part, size, theme);
    return;
  }
  const s = sizes[size];
  const line = name === "agents" || name.startsWith("exit-"); // the Agents tab page: one theme of its own, so its files carry no theme
  // The image viewer run on a phone uses a touch page (taps, not mouse clicks); no other run changes.
  const touch = name === "image-viewer" && s.compact;
  const page = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 1, reducedMotion: reduce ? "reduce" : "no-preference", ...(touch ? { hasTouch: true, isMobile: true } : null) });
  page.on("pageerror", (e) => failures.push(e.stack || String(e)));
  await page.goto(line ? `file://${path.join(tmp, "agents.html")}?state=${EXIT_STATE[name] ?? "live"}${s.compact ? "&compact=1" : ""}${langParam}` : `file://${path.join(tmp, "index.html")}?theme=${theme}${s.compact ? "&compact=1" : ""}${name === "follow-up-report" || name === "follow-up-add" || name === "follow-up-edit" ? "&scenario=follow-ups" : ""}${langParam}`);
  await page.waitForTimeout(1200);
  if (line) await settle(page);
  const click = (n) => page.getByRole("button", { name: n }).first().click({ timeout: 3000 });
  const tab = async (n) => {
    const key = tabKeyFor(n);
    const label = key ? await tr(page, key, n) : n;
    await page.getByText(label, { exact: true }).first().click({ timeout: 3000 });
  };
  const base = path.join(out, `${name}${name === "view" ? "-" + (args.to ?? "Stats").toLowerCase() : ""}-${size}${line ? "" : `-${theme}`}${reduce ? "-reduce" : ""}`);
  const times = [];
  let t0 = 0, i = 0;
  const shoot = async (count) => {
    for (let k = 0; k < count; k++) {
      if (!t0) t0 = Date.now();
      times.push(Date.now() - t0);
      await page.screenshot({ path: `${base}-${String(i++).padStart(2, "0")}.png` });
      await page.waitForTimeout(25);
    }
  };
  const ensureNewRequest = async () => {
    const newReq = await tr(page, "requests.compose.title", "New request");
    if (!(await page.getByRole("button", { name: newReq }).count())) {
      const reqsRe = patternFromTemplate(`${await tr(page, "requests.indicator.idle", "Requests")}__ANY__`, { __ANY__: ".*" });
      await page.getByRole("button", { name: reqsRe }).first().click({ timeout: 3000 });
      await page.waitForTimeout(400);
    }
    return newReq;
  };
  if (name === "press") {
    const newReq = await ensureNewRequest();
    const b = page.getByRole("button", { name: newReq }).first();
    await shoot(1);
    await b.hover(); await page.mouse.down(); await shoot(5); await page.mouse.up(); await shoot(6);
  } else if (name === "view") {
    const to = args.to ?? "Stats";
    if (args.from) { await tab(args.from); await page.waitForTimeout(900); }
    await shoot(1); await tab(to); await shoot(12);
  } else if (name === "permissions") {
    await page.getByLabel(await tr(page, "settings.board.title", "Settings"), { exact: true }).first().click({ timeout: 3000 });
    await page.waitForTimeout(500);
    await shoot(1);
    await page.getByRole("button", { name: await tr(page, "settings.apm.group.permissions", "Permissions"), exact: true }).click({ timeout: 3000 });
    await shoot(12);
  } else if (name === "settings") {
    await shoot(1); await page.getByLabel(await tr(page, "settings.board.title", "Settings"), { exact: true }).first().click({ timeout: 3000 }); await shoot(12);
  } else if (name === "image-viewer") {
    // The image viewer of the review sheet: open on the first image, Next, zoom in, then Escape. Each step is filmed. The run also checks
    // that Escape closes only the viewer, that focus returns to the thumbnail, and that the sheet keeps its scroll position (a failure fails the run).
    await page.getByText(await tr(page, LABEL_KEY.reviews, LABEL.reviews), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
    await page.waitForTimeout(400);
    await pickPrFilter(page, s.compact);
    const reviewRe = patternFromTemplate(await tr(page, "needsYou.reviewPr", "Review PR #__NUM__", { n: "__NUM__" }), { __NUM__: "\\d+" });
    await page.getByRole("button", { name: reviewRe }).first().click({ timeout: 3000 });
    await page.waitForTimeout(600);
    await requireDialog(page, failures, `image-viewer ${size} ${theme}`);
    await setSheetWidth(page, s.sheet, `${size} ${theme}`);
    const heading = page.getByRole("heading", { name: await tr(page, "review.images.title", "Images"), exact: true }).first();
    await heading.waitFor({ timeout: 4000 });
    await heading.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    const named = patternFromTemplate(await tr(page, "review.images.named", "Image __N__ of __C__: __CAP__", { n: "__N__", count: "__C__", caption: "__CAP__" }), { __N__: "\\d+", __C__: "\\d+", __CAP__: ".*" });
    const thumb = page.getByRole("button", { name: named }).first();
    await thumb.waitFor({ timeout: 4000 });
    const thumbName = await thumb.getAttribute("aria-label");
    const scrollOf = () => heading.evaluate((el) => { let n = el; while (n && n.scrollHeight <= n.clientHeight + 1) n = n.parentElement; return n ? n.scrollTop : -1; });
    const before = await scrollOf();
    await shoot(1);
    await thumb.focus();
    await thumb.click({ timeout: 3000 });
    await shoot(12);
    await page.keyboard.press("ArrowRight"); await shoot(8);
    await click(await tr(page, "review.viewer.zoomIn", "Zoom in")); await shoot(10);
    await click(await tr(page, "review.viewer.actualA11y", "Show the image at 100%")); await shoot(10);
    const closeName = await tr(page, "review.viewer.close", "Close image");
    const touchProblems = [];
    if (touch) {
      // Touch: every viewer button measures at least 44 x 44 and acts on a tap; then Close, also after Zoom in, closes the viewer.
      const btn = (label) => page.getByRole("button", { name: label, exact: true }).first();
      const names = ["review.viewer.close", "review.viewer.previous", "review.viewer.next", "review.viewer.zoomOut", "review.viewer.fitA11y", "review.viewer.actualA11y", "review.viewer.zoomIn"];
      const labels = await Promise.all(names.map((k) => tr(page, k, k)));
      for (const label of labels) {
        const box = await btn(label).boundingBox();
        if (!box || box.width < 43.5 || box.height < 43.5) touchProblems.push(`button "${label}" is ${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : "missing"}, less than 44x44`);
      }
      // The picture's transform (scale a, offset e) is the effect of a zoom or pan; the position text is the effect of Previous and Next.
      const view = () => page.getByRole("img").last().evaluate((el) => {
        let n = el; while (n && window.getComputedStyle(n).transform === "none") n = n.parentElement;
        const m = n ? new window.DOMMatrix(window.getComputedStyle(n).transform) : null;
        return { scale: m ? m.a : 1, x: m ? m.e : 0 };
      });
      const posRe = patternFromTemplate(await tr(page, "review.viewer.position", "__N__ of __C__", { n: "__N__", count: "__C__" }), { __N__: "\\d+", __C__: "\\d+" });
      const posText = () => page.getByText(posRe).first().textContent();
      const tap = async (label, what) => {
        const b = await view(), p = await posText();
        await btn(label).tap({ timeout: 3000 }); await page.waitForTimeout(600);
        return { before: b, after: await view(), pos: [p, await posText()], what };
      };
      const expectScale = (r, dir) => { if (dir * (r.after.scale - r.before.scale) <= 0.001) touchProblems.push(`a tap on ${r.what} did not change the zoom`); };
      const fit = await tap(labels[4], "Fit"); const fitScale = fit.after.scale;
      const zin = await tap(labels[6], "Zoom in"); expectScale(zin, 1);
      const actual = await tap(labels[5], "100%");
      if (Math.abs(actual.after.scale - 1) > 0.02 && Math.abs(actual.after.scale - 1 / (await page.evaluate(() => window.devicePixelRatio))) > 0.02) touchProblems.push(`a tap on 100% gave the zoom ${actual.after.scale.toFixed(2)}`);
      const zout = await tap(labels[3], "Zoom out"); expectScale(zout, -1);
      const back = await tap(labels[4], "Fit"); if (Math.abs(back.after.scale - fitScale) > 0.01) touchProblems.push("a tap on Fit did not bring back the Fit zoom");
      const prev = await tap(labels[1], "Previous"); if (prev.pos[0] === prev.pos[1]) touchProblems.push("a tap on Previous did not change the position");
      const next = await tap(labels[2], "Next"); if (next.pos[0] === next.pos[1]) touchProblems.push("a tap on Next did not change the position");
      await tap(labels[6], "Zoom in"); await tap(labels[6], "Zoom in");
      // A touch drag pans the zoomed picture; the Stage must let go afterwards, so the Close tap below still works.
      const stage = await page.getByRole("img").last().boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const at = (x, y) => [{ x, y, id: 1 }];
      const cx = page.viewportSize().width / 2, cy = stage ? stage.y + stage.height / 2 : 300;
      const panBefore = await view();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(cx, cy) });
      for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(cx - i * 12, cy) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(400);
      if (Math.abs((await view()).x - panBefore.x) < 1) touchProblems.push("a touch drag did not pan the zoomed picture");
      await shoot(10);
      await btn(closeName).tap({ timeout: 3000 }); await page.waitForTimeout(400); await shoot(10);
    } else {
      await page.keyboard.press("Escape"); await page.waitForTimeout(400); await shoot(10);
    }
    const sheetOpen = await page.getByRole("dialog").first().isVisible().catch(() => false);
    const viewerGone = (await page.getByRole("button", { name: closeName }).count()) === 0;
    const focusOk = await thumb.evaluate((el) => document.activeElement === el);
    const after = await scrollOf();
    const how = touch ? "a tap on Close" : "Escape";
    const problems = [...touchProblems, !sheetOpen && `${how} closed the review sheet`, !viewerGone && `${how} left the viewer open`, !focusOk && `focus did not return to the thumbnail "${thumbName}"`, after !== before && `the sheet scroll moved from ${before} to ${after}`].filter(Boolean);
    console.log(`image viewer ${size} ${theme}: ${problems.length ? problems.join("; ") : "ok"}`);
    if (problems.length) failures.push(`image viewer ${size} ${theme}: ${problems.join("; ")}`);
  } else if (name === "sheet") {
    const newReq = await ensureNewRequest();
    await shoot(1); await click(newReq); await shoot(10); await page.keyboard.press("Escape"); await shoot(10);
  } else if (name === "follow-up-report") {
    // The follow-up report of the `follow-ups` scenario opens from the list: on a wide screen beside it, on a phone in a sheet.
    await shoot(1);
    await page.getByLabel(/^Open the follow-up list/).first().click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await shoot(1);
    await page.getByLabel("Open the report of Do all queued PRs appear on the board?").first().click({ timeout: 3000 });
    await shoot(14);
    // The Details group of the v4 latest report: closed above, open here (the history read brings its text).
    // A `--ref` tree from before the group, or another language, has no such control: the frame then repeats the closed view.
    const details = page.getByLabel("Show the details of this report").first();
    if (await details.count()) await details.click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await shoot(1);
  } else if (name === "follow-up-edit") {
    // The report of the first item, then the Edit follow-up sheet that loads its record.
    await page.getByLabel(/^Open the follow-up list/).first().click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await page.getByLabel("Open the report of Do all queued PRs appear on the board?").first().click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await page.getByLabel(/^Edit the title, question, hints and end date of /).first().click({ timeout: 3000 });
    await shoot(14);
    // The AI rewrite: an instruction, then the proposal as a change against the current text (fixture answer, no agent).
    await page.getByLabel("Ask for a rewrite (optional)").first().fill("Do not read the daemon log. Use the tab open records.");
    await page.getByLabel("Propose a new question and hints from the instruction").first().click({ timeout: 3000 });
    await page.getByLabel("Put the proposed question and hints into the fields").first().waitFor({ timeout: 3000 });
    await page.waitForTimeout(400);
    await shoot(1);
  } else if (name === "follow-up-add") {
    // The Add follow-up sheet (Add and try now), then the report of the item with no report (Try now).
    await page.getByLabel(/^Open the follow-up list/).first().click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await page.getByLabel("Add a follow-up").first().click({ timeout: 3000 });
    await shoot(12);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    await page.getByLabel("Open the report of Docs search usage").first().click({ timeout: 3000 });
    await shoot(14);
  } else if (name === "move") {
    // Card MOVE_FRAME.number moves from its column to MOVE_FRAME.to. The row of the card's own state is inert, so the sheet row is picked inside the dialog.
    const columnKey = (state) => `tasks.column.${state.toLowerCase()}`;
    const fromCol = await tr(page, columnKey(MOVE_FRAME.from), MOVE_FRAME.from);
    const toCol = await tr(page, columnKey(MOVE_FRAME.to), MOVE_FRAME.to);
    const moveBtn = page.getByRole("button", { name: await tr(page, "tasks.card.moveA11y", `Move #${MOVE_FRAME.number}`, { number: MOVE_FRAME.number }), exact: true }).first();
    await tab("Tasks"); await page.waitForTimeout(800);
    if (s.compact) { await page.getByText(fromCol, { exact: true }).first().click({ timeout: 3000 }); await page.waitForTimeout(800); } // a phone shows one column at a time
    const before = await moveBtn.boundingBox({ timeout: 3000 });
    await shoot(1);
    await moveBtn.click({ timeout: 3000 }); await page.waitForTimeout(500);
    await page.getByRole("dialog").getByText(toCol, { exact: true }).first().click({ timeout: 3000 });
    await shoot(30); // the 600 ms round trip, then the move and the settle
    // On a phone the board stays on the source column: open the destination to show the card there. On wide the card changes column, so its button moves sideways.
    if (s.compact) { await page.getByText(toCol, { exact: true }).first().click({ timeout: 3000 }); await page.waitForTimeout(400); await shoot(3); }
    const after = await moveBtn.boundingBox({ timeout: 3000 }).catch(() => null);
    if (!after || (!s.compact && after.x === before?.x)) failures.push(`move-${size}-${theme}: card #${MOVE_FRAME.number} did not reach ${toCol}`);
  } else if (name === "move-sheet") {
    const inProgress = await tr(page, "tasks.column.working", "In progress");
    const moveRe = patternFromTemplate(await tr(page, "tasks.card.moveA11y", "Move #__NUM__", { number: "__NUM__" }), { __NUM__: "\\d+" });
    await tab("Tasks"); await page.waitForTimeout(800);
    if (s.compact) { await page.getByText(inProgress, { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep); await page.waitForTimeout(800); }
    await shoot(1); // the card footer
    await click(moveRe); await page.waitForTimeout(700);
    await shoot(1); // the open sheet with its action rows
  } else if (name === "machine-decisions") {
    // The Decisions section at the top of the Machine page: the machine decision card with its Start discussion button.
    await page.getByRole("button", { name: /^Machine/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(800);
    await shoot(1);
  } else if (name === "flip") {
    // The claude card of the Machine page turns to its sliders, then Escape turns it back (English labels only).
    await page.getByRole("button", { name: /^Machine/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(800);
    const session = page.getByRole("button", { name: /^claude: pauses at/ }).first();
    await session.scrollIntoViewIfNeeded({ timeout: 3000 });
    await shoot(1); await session.click({ timeout: 3000 }); await shoot(16);
    await page.keyboard.press("Escape"); await shoot(12);
  } else if (name === "in-flight-details") {
    // The expand control of the back-off row in the fixture (`PR #63`) shows its details, then hides them.
    // The control keeps one label; its expanded state changes.
    const details = page.getByRole("button", { name: await tr(page, "inFlight.row.details", "Details of PR #63", { pr: 63 }), exact: true }).first();
    await details.scrollIntoViewIfNeeded({ timeout: 3000 });
    await page.waitForTimeout(300);
    await shoot(1); await details.click({ timeout: 3000 }); await shoot(14);
    await details.click({ timeout: 3000 }); await shoot(10);
  } else if (name === "exit-ship" || name === "exit-plan") {
    // The line moves one step (harness ?then=): crate 223 ships, or crate 214 finishes Plan. The frames film the exit.
    await shoot(1); await page.evaluate("window.__next()"); await shoot(60);
  } else if (name === "agents") {
    // Issue history: type 219 in the footer, then Open: the task brief of issue 219 opens.
    await page.getByLabel(await tr(page, "agents.history.inputA11y", "Issue history issue number")).first().fill("219", { timeout: 3000 });
    await shoot(1); await click(await tr(page, "agents.history.openA11y", "Open issue history")); await shoot(30);
  } else if (name === "count" && s.compact) {
    throw new Error("count is wide only: the phone layout has no Answer button in the fixture inbox");
  } else if (name === "count") {
    const answerRe = patternFromTemplate(
      await tr(page, "needsYou.decision.answerRecA11y", "Answer d-7: A. Keep an alias (recommended), __ANY__", { id: "d-7", label: "A. Keep an alias", effect: "__ANY__" }),
      { __ANY__: ".*" },
      false,
    );
    await shoot(1); await click(answerRe); await shoot(30); // the 600 ms round trip, then the answer and the count change
  }
  fs.writeFileSync(`${base}-frames.json`, JSON.stringify(times));
  console.log(`${base}-NN.png (${i} frames)`);
  await page.close();
}
// The ref's tree for the Agents page: its client, shared code and scripts/screenshots. It also limits agentStates to the states
// that the ref knows. Returns the ref's scripts/screenshots folder; a ref that cannot render the page stops the run.
function extractAgentsRef(work) {
  const exists = (p) => { try { execFileSync("git", ["cat-file", "-e", `${args.ref}:${p}`], { cwd: root, stdio: "ignore" }); return true; } catch { return false; } };
  const stop = (message) => { console.error(message); fs.rmSync(work, { recursive: true, force: true }); process.exit(1); };
  if (!exists("scripts/screenshots/agents-harness.tsx")) stop(missingHarnessMessage(args.ref));
  const dir = path.join(work, "ref-agents");
  fs.mkdirSync(dir);
  const tar = execFileSync("git", ["archive", args.ref, "client", "shared", "scripts/screenshots"], { cwd: root, maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
  const shots = path.join(dir, "scripts/screenshots");
  if (!agentStates.length) return shots;
  try {
    const refStates = parseAgentStates(fs.readFileSync(path.join(shots, "agents-fixtures.ts"), "utf8"), args.ref);
    const r = resolveAgentStates({ requested: args.states ? agentStates : null, defaults: agentStates, refStates, ref: args.ref });
    agentStates = r.states;
    if (r.skipped.length) console.log(`${args.ref} does not know the Agents state ${r.skipped.join(", ")}: skipped.`);
  } catch (e) { stop(firstLine(e)); }
  return shots;
}
fs.mkdirSync(path.join(root, ".apm/tmp"), { recursive: true });
fs.mkdirSync(out, { recursive: true });
let browser;
const work = fs.mkdtempSync(path.join(root, ".apm/tmp/shots-"));
try {
  // The code to render: this checkout, or the client and shared code of a ref extracted next to a copy of this script.
  const tmp = path.join(work, "build");
  fs.mkdirSync(tmp);
  let src = root;
  if (args.ref) {
    const refDir = path.join(work, "ref");
    fs.mkdirSync(refDir);
    const tar = execFileSync("git", ["archive", args.ref, "client", "shared"], { cwd: root, maxBuffer: 1 << 28 });
    execFileSync("tar", ["-x", "-C", refDir], { input: tar });
    fs.cpSync(path.join(root, "scripts/screenshots"), path.join(refDir, "scripts/screenshots"), { recursive: true });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(refDir, "node_modules"));
    src = refDir;
  }
  const here = path.join(src, "scripts/screenshots");
  // The Agents page of a ref builds from the ref's own client, shared code, harness, fixtures and shims: this checkout's
  // fixtures follow this checkout's client types, so they would not fit the ref's client.
  const wantsAgents = agentStates.length || FRAMES.some((f) => f === "agents" || f.startsWith("exit-"));
  const agentsHere = args.ref && wantsAgents ? extractAgentsRef(work) : here;
  const hasI18n = fs.existsSync(path.join(src, "client/i18n/index.ts"));
  const i18nStub = path.join(tmp, "i18n-stub.js");
  if (!hasI18n) fs.writeFileSync(i18nStub, "export const setLanguage = () => {}; export const t = null;\n");
  const bundle = (entry, outfile, dir = here) => build({
    entryPoints: [path.join(dir, entry)], bundle: true, outfile: path.join(tmp, outfile), format: "iife", jsx: "automatic", logLevel: "error",
    define: { "process.env.NODE_ENV": '"development"', __DEV__: "true", global: "window" },
    alias: {
      "react-native": "react-native-web",
      "@getpaseo/plugin/client/ui": path.join(dir, "shim-ui.tsx"),
      "@getpaseo/plugin/client": path.join(dir, "shim-client.tsx"),
    },
    plugins: i18nStubPlugin(hasI18n, i18nStub),
    resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".web.js", ".mjs", ".js", ".json"],
    loader: { ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
  });
  const html = (name, script) => fs.writeFileSync(path.join(tmp, name), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="${script}"></script>`);
  await bundle("harness.tsx", "app.js");
  html("index.html", "app.js");
  if (wantsAgents) {
    await bundle("agents-harness.tsx", "agents.js", agentsHere);
    html("agents.html", "agents.js");
  }
  browser = await launchBrowser(chromium, { executablePath: chrome });
  if (FRAMES.length) {
    for (const name of FRAMES) for (const size of wanted) for (const theme of name === "agents" || name.startsWith("exit-") ? themes.slice(0, 1) : themes) await recordFrames(browser, tmp, name, size, theme).catch((e) => { failures.push(`${name} ${size} ${theme}: ${firstLine(e)}`); });
  } else for (const scenario of boardViews.length ? (scenarios.length ? scenarios : [""]) : []) for (const size of wanted) for (const theme of themes) {
    const s = sizes[size];
    const page = await browser.newPage({ viewport: { width: s.width, height: height ?? s.height }, deviceScaleFactor: 1, reducedMotion: reduce ? "reduce" : "no-preference" });
    page.on("pageerror", (e) => failures.push(e.stack || String(e)));
    await page.goto(`file://${path.join(tmp, "index.html")}?theme=${theme}${s.compact ? "&compact=1" : ""}${scenario ? `&scenario=${scenario}` : ""}${langParam}`);
    await page.waitForTimeout(800);
    // Onboarding has no tabs: one picture is the whole screen.
    for (const view of scenario === "onboarding" || scenario === "signedout" ? [""] : boardViews) {
      if (!view) {
        // no tab to open
      } else if (SHEETS.includes(view)) {
        // Each review-sheet view starts from a fresh page: open Reviews, press Review on the first card, then go as far as the view says.
        await page.reload();
        await page.waitForTimeout(800);
        await page.getByText(await tr(page, LABEL_KEY.reviews, LABEL.reviews), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
        await page.waitForTimeout(400);
        await pickPrFilter(page, s.compact);
        const reviewRe = patternFromTemplate(await tr(page, "needsYou.reviewPr", "Review PR #__NUM__", { n: "__NUM__" }), { __NUM__: "\\d+" });
        await page.getByRole("button", { name: reviewRe }).first().click({ timeout: 3000 }).catch(optionalStep);
        await page.waitForTimeout(600);
        // A size with `sheet` sets the dialog width (the dialog stops at 560 px otherwise) and prints the width it got.
        await requireDialog(page, failures, `${view} ${size} ${theme}`);
        await setSheetWidth(page, s.sheet, `${size} ${theme}`);
        if (view === "review-sheet-images" || view === "review-sheet-viewer") {
          await showImages(page, view, failures, `${view} ${size} ${theme}`);
        } else if (view === "review-sheet-revise") {
          const reviseRe = patternFromTemplate(await tr(page, "review.sheet.reviseA11y", "Request changes on PR #__NUM__", { n: "__NUM__" }), { __NUM__: "\\d+" });
          await page.getByRole("button", { name: reviseRe }).first().click({ timeout: 3000 }).catch(optionalStep);
          await page.getByLabel(await tr(page, "review.sheet.message", "Message"), { exact: true }).first().fill("Rename the flag and keep the old name as an alias.").catch(optionalStep);
          await page.waitForTimeout(300);
        } else if (view !== "review-sheet") {
          const approveRe = patternFromTemplate(await tr(page, "review.sheet.approveA11y", "Approve PR #__NUM__", { n: "__NUM__" }), { __NUM__: "\\d+" });
          await page.getByRole("button", { name: approveRe }).first().click({ timeout: 3000 }).catch(optionalStep);
          await page.waitForTimeout(300);
        }
        if (view === "review-sheet-approved") {
          const confirmRe = patternFromTemplate(await tr(page, "review.approval.approveA11y", "Approve PR #__NUM__ at commit __SHA__", { n: "__NUM__", sha: "__SHA__" }), { __NUM__: "\\d+", __SHA__: ".+" });
          await page.getByRole("button", { name: confirmRe }).first().click({ timeout: 3000 }).catch(optionalStep);
          await page.waitForTimeout(50); // the shot follows 600 ms later, inside the old sheet's 800 ms result line
        }
      } else if (SECTIONS[view]) {
        await openForYouSection(page, failures, `${view} ${size} ${theme}`, view);
      } else if (view === "request") {
        // From a fresh page (an earlier view may have left Settings or a sheet open); a missing button fails the run.
        await page.reload();
        await page.waitForTimeout(800);
        const newReq = await tr(page, "requests.compose.title", "New request");
        const reqsRe = patternFromTemplate(`${await tr(page, "requests.indicator.idle", "Requests")}__ANY__`, { __ANY__: ".*" });
        // The button sits in the Requests sheet when no sidebar shows it.
        if (!(await page.getByRole("button", { name: newReq }).count())) {
          await page.getByRole("button", { name: reqsRe }).first().click({ timeout: 3000 });
          await page.waitForTimeout(400);
        }
        await page.getByRole("button", { name: newReq }).first().click({ timeout: 3000 });
        await page.waitForTimeout(600);
      } else if (view === "request-preview") {
        await page.reload();
        await page.waitForTimeout(800);
        const reqsRe = patternFromTemplate(`${await tr(page, "requests.indicator.idle", "Requests")}__ANY__`, { __ANY__: ".*" });
        await page.getByRole("button", { name: reqsRe }).first().click({ timeout: 3000 });
        await page.waitForTimeout(400);
        await page.getByRole("button", { name: await tr(page, "requests.previewA11y", "Preview draft before filing") }).first().click({ timeout: 3000 });
        await page.waitForTimeout(600);
      } else if (view === "requests-list") {
        await page.reload();
        await page.waitForTimeout(800);
        const reqsRe = patternFromTemplate(`${await tr(page, "requests.indicator.idle", "Requests")}__ANY__`, { __ANY__: ".*" });
        await page.getByRole("button", { name: reqsRe }).first().click({ timeout: 3000 });
        await page.waitForTimeout(600);
      } else if (view === "agents-sheet" || view === "agent-profile") {
        await openAgents(page, view, s.compact);
      } else if (view === "apm-config" || view === "stats-checkout") {
        // From a fresh page (an earlier view may have left a page open). The tab, then the control that opens the page; a ref
        // that predates it has the old place instead (the gear's APM pane, the Agent statistics group of Settings).
        await page.reload();
        await page.waitForTimeout(800);
        const tabLabel = view === "apm-config" ? await tr(page, LABEL_KEY.apm, LABEL.apm) : await tr(page, LABEL_KEY.stats, LABEL.stats);
        await page.getByText(tabLabel, { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
        await page.waitForTimeout(400);
        const profileOpen = patternFromTemplate(await tr(page, "engine.profile.openA11y", "Profile __NAME__, __OV__. Open the APM configuration", { name: "__NAME__", overrides: "__OV__" }), { __NAME__: ".*", __OV__: ".*" }, false);
        const changeCk = await tr(page, "stats.checkout.changeA11y", "Change checkout");
        const chooseCk = await tr(page, "stats.chooseCheckout", "Choose checkout");
        const opener = view === "apm-config"
          ? page.getByLabel(new RegExp(`^(${profileOpen.source}|Profile .*\\. Open (Settings|the APM configuration))$`))
          : page.getByRole("button", { name: new RegExp(`^(${patternFromTemplate(changeCk, {}, false).source}|${patternFromTemplate(chooseCk, {}, false).source})$`) });
        // On a phone the Profile row sits under the closed Details row.
        if (view === "apm-config" && !(await opener.count())) {
          const detailsRe = patternFromTemplate(await tr(page, "engine.row.detailsA11y", "Details, __NAMES__", { names: "__NAMES__" }), { __NAMES__: ".*" });
          await page.getByLabel(detailsRe).first().click({ timeout: 3000 }).catch(optionalStep);
          await page.waitForTimeout(300);
        }
        if (await opener.count()) await opener.first().click({ timeout: 3000 });
        else {
          await page.getByLabel(await tr(page, "settings.board.title", "Settings"), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
          await page.waitForTimeout(300);
          if (view === "apm-config") await page.getByLabel("Settings pane").getByRole("tab", { name: "APM", exact: true }).click({ timeout: 3000 }).catch(optionalStep);
          else await page.getByLabel(/^Checkout path of /).first().scrollIntoViewIfNeeded({ timeout: 3000 }).catch(optionalStep);
        }
        await page.waitForTimeout(400);
      } else if (SETTINGS.has(view)) {
        await openSettings(page, view, scenario);
      } else await page.getByText(await tr(page, LABEL_KEY[view], LABEL[view]), { exact: true }).first().click({ timeout: 3000 }).catch(optionalStep);
      for (const text of openText ? openText.split(">") : []) {
        // The label keeps its 3 s wait for a control that renders late; only then does the exact text count.
        const byLabel = page.getByLabel(text.trim()).first();
        const target = await byLabel.waitFor({ timeout: 3000 }).then(() => byLabel, () => page.getByText(text.trim(), { exact: true }).first());
        await target.click({ timeout: 3000 });
        await page.waitForTimeout(400);
      }
      await page.waitForTimeout(600);
      if (scrollTargets.length) {
        let found = false;
        for (const label of scrollTargets) {
          const target = page.getByText(label, { exact: true }).first();
          if (!(await target.count())) continue;
          await target.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
          found = true;
          break;
        }
        if (!found) throw new Error(`No screenshot scroll target in ${view}: ${scrollTargets.join(", ")}`);
      }
      // --check-overflow "<first text>,<last text>": fails the run when an element inside the smallest container that holds both texts
      // sticks out of the right edge of the viewport (a line that needs a sideways scroll).
      if (args["check-overflow"]) {
        const [first, last] = args["check-overflow"].split(",").map((t) => t.trim());
        const wide = await page.evaluate(([x, y]) => {
          const byText = (t) => [...document.querySelectorAll("body *")].find((el) => el.children.length === 0 && el.textContent?.trim() === t);
          const start = byText(x), end = byText(y);
          let box = start;
          while (box && end && !box.contains(end)) box = box.parentElement;
          if (!start || !end || !box) return ["no container for the texts"];
          return [box, ...box.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 && el.getBoundingClientRect().width > 0)
            .slice(0, 5).map((el) => `${el.tagName} ${Math.round(el.getBoundingClientRect().right)}px "${(el.textContent ?? "").slice(0, 40)}"`);
        }, [first, last]);
        console.log(`overflow ${size} ${theme}: ${wide.length ? wide.join("; ") : "none"}`);
        if (wide.length) failures.push(`overflow ${size} ${theme}: ${wide.join("; ")}`);
      }
      // --check-layout reviews: the For you Follow-up button against the Needs you heading and its card group. Both edges of the
      // button, and the left edge of its label, match within 1 px; the button is at least 44 px high; its chevron sits in the
      // rightmost 44 px. Use it with --scenarios follow-ups. A missing element, or a difference, fails the run.
      if (args["check-layout"] === "reviews" && view === "reviews") {
        const entryRe = patternFromTemplate(await tr(page, "followUp.entryA11y", "Open the follow-up list, __N__ items", { count: "__N__" }), { __N__: "\\d+" });
        const heading = page.getByRole("heading", { name: await tr(page, "needsYou.title", "Needs you"), exact: true }).first();
        const button = page.getByRole("button", { name: entryRe }).first();
        const found = (await heading.count()) && (await button.count());
        const m = found ? await page.evaluate(([h, b]) => {
          const r = (el) => el.getBoundingClientRect();
          const section = h.parentElement.parentElement, label = b.querySelector("[role=heading]"), icon = b.querySelector("svg");
          if (!label || !icon) return null;
          return { top: r(b).top, left: r(b).left, right: r(b).right, height: r(b).height, labelLeft: r(label).left, headingLeft: r(h).left,
            sectionLeft: r(section).left, sectionRight: r(section).right, chevronMid: (r(icon).left + r(icon).right) / 2 };
        }, [await heading.elementHandle(), await button.elementHandle()]) : null;
        const problems = [];
        if (!m) problems.push("the Follow-up button, its label or its chevron, or the Needs you heading, is missing");
        else {
          const off = (a, b) => Math.abs(a - b) > 1;
          if (off(m.left, m.sectionLeft)) problems.push(`left edge ${m.left} vs card group ${m.sectionLeft}`);
          if (off(m.right, m.sectionRight)) problems.push(`right edge ${m.right} vs card group ${m.sectionRight}`);
          if (off(m.labelLeft, m.headingLeft)) problems.push(`label left ${m.labelLeft} vs Needs you heading ${m.headingLeft}`);
          if (m.height < 43.5) problems.push(`height ${m.height} is under 44`);
          if (off(m.chevronMid, m.right - 22)) problems.push(`chevron center ${m.chevronMid} vs ${m.right - 22}`);
        }
        console.log(`layout ${size} ${theme}: ${problems.length ? problems.join("; ") : "ok"}`);
        if (problems.length) failures.push(`layout ${size} ${theme}: ${problems.join("; ")}`);
      }
      const file = path.join(out, `${[scenario, view].filter(Boolean).join("-")}-${size}-${theme}${openText ? "-open" : ""}${reduce ? "-reduce" : ""}.png`);
      await page.screenshot({ path: file });
      console.log(file);
      // --check links: the first Recently merged title link (For you) opens its PR once on Enter and once more on a click.
      // It runs after the screenshot, because it reloads the page. The shim of openExternalUrl records each call in window.__openedUrls.
      // A missing link, or a call count other than one per action, fails the run.
      if (args.check === "links" && view === "reviews") {
        const problems = [];
        await openForYouSection(page, problems, `links ${size} ${theme}`, "recently-merged");
        const labelRe = patternFromTemplate(await tr(page, "merged.row.label", "Open merged PR #{pr}{title} on GitHub, merged {age} ago", { pr: "__NUM__", title: "__TITLE__", age: "__AGE__" }), { __NUM__: "\\d+", __TITLE__: ".*", __AGE__: ".*" }, false);
        const link = page.getByRole("link", { name: labelRe }).first();
        if (!problems.length && !(await link.count())) problems.push("the first Recently merged title link is missing");
        if (!problems.length) {
          const pr = (await link.getAttribute("aria-label"))?.match(/#(\d+)/)?.[1];
          const opened = () => page.evaluate(() => window.__openedUrls ?? []);
          await page.evaluate(() => { window.__openedUrls = []; });
          // A key press first, so the focus that follows counts as keyboard focus and the ring shows; the picture proves the ring stays.
          await page.keyboard.press("Shift");
          await link.focus();
          await page.screenshot({ path: path.join(out, `recently-merged-link-focus-${size}-${theme}.png`) });
          await page.keyboard.press("Enter");
          await page.waitForTimeout(300);
          const byKey = await opened();
          if (byKey.length !== 1 || !byKey[0].endsWith(`/pull/${pr}`)) problems.push(`Enter gave ${byKey.length} openExternalUrl call(s): ${byKey.join(", ") || "none"}; expected one for PR ${pr}`);
          await link.click();
          await page.waitForTimeout(300);
          const byClick = (await opened()).slice(byKey.length);
          if (byClick.length !== 1 || byClick[0] !== byKey[0]) problems.push(`a click gave ${byClick.length} more call(s): ${byClick.join(", ") || "none"}; expected one for the same URL`);
        }
        console.log(`links ${size} ${theme}: ${problems.length ? problems.join("; ") : "ok"}`);
        if (problems.length) failures.push(`links ${size} ${theme}: ${problems.join("; ")}`);
      }
      if (view === "request" || view === "request-preview" || view === "requests-list") { await page.reload(); await page.waitForTimeout(800); } // closes the sheet for the next view
    }
    await page.close();
  }
  // The rich sidebar entry on its own, at the host's default, narrowest and phone widths.
  for (const scenario of views.includes("sidebar") ? (scenarios.length ? scenarios : [""]) : []) for (const size of wanted) for (const theme of themes) for (const width of size === "phone" ? [390] : [320, 200]) {
    const page = await browser.newPage({ viewport: { width, height: 260 }, deviceScaleFactor: 2 });
    page.on("pageerror", (e) => failures.push(e.stack || String(e)));
    await page.goto(`file://${path.join(tmp, "index.html")}?view=sidebar&width=${width}&theme=${theme}${size === "phone" ? "&compact=1" : ""}${scenario ? `&scenario=${scenario}` : ""}${langParam}`);
    await page.waitForTimeout(500);
    const file = path.join(out, `${[scenario, "sidebar"].filter(Boolean).join("-")}-${size}${width === 200 ? "-narrow" : ""}-${theme}.png`);
    await page.screenshot({ path: file });
    console.log(file);
    await page.close();
  }
  // The line draws its own theme, so --themes applies only to the states that open the task brief (brief-*, history): the
  // sheet is drawn in the host's tokens. Those files end in -<theme>; the other states make one file.
  for (const state of FRAMES.length ? [] : agentStates) for (const size of wanted) for (const theme of state.startsWith("brief") || state === "history" ? themes : [null]) {
    const s = sizes[size];
    const page = await browser.newPage({ viewport: { width: s.width, height: height ?? s.height }, deviceScaleFactor: 1 });
    page.on("pageerror", (e) => failures.push(e.stack || String(e)));
    await page.goto(`file://${path.join(tmp, "agents.html")}?state=${state}${s.compact ? "&compact=1" : ""}${theme ? `&theme=${theme}` : ""}${langParam}`);
    await page.waitForTimeout(800);
    for (const text of openText ? openText.split(">") : []) { await page.getByLabel(text.trim()).first().click({ timeout: 3000 }); await page.waitForTimeout(600); }
    // history: type 219 in the footer's Issue history and open it, so the picture shows the task brief of issue 219.
    // history-invalid: type 0 and press Open, so the picture shows the footer's error.
    if (state === "history" || state === "history-invalid") {
      await page.getByLabel(await tr(page, "agents.history.inputA11y", "Issue history issue number")).first().fill(state === "history" ? "219" : "0");
      await page.getByRole("button", { name: await tr(page, "agents.history.openA11y", "Open issue history") }).first().click();
      await page.waitForTimeout(1200);
    }
    // brief-*: press a crate or a robot of issue 219, so the picture shows the task brief it opens.
    if (state.startsWith("brief")) {
      const targetRe = state === "brief-robot" || state === "brief-stale"
        ? new RegExp(patternFromTemplate(await tr(page, "agents.booth.repoRobotOpenA11y", "__WHO__, __STATE__. Open", { who: "__WHO__", state: "__STATE__" }), { __WHO__: ".*implementer.*", __STATE__: ".*" }).source, "i")
        : patternFromTemplate(await tr(page, "agents.crate.openA11y", "__LABEL__. Open", { label: "__LABEL__" }), { __LABEL__: "#219 .*" });
      await page.getByRole("button", { name: targetRe }).first().click();
      await page.waitForTimeout(1200);
    }
    await settle(page);
    const file = path.join(out, `agents-${state}-${size}${theme ? `-${theme}` : ""}${openText ? "-open" : ""}.png`);
    await page.screenshot({ path: file });
    console.log(file);
    await page.close();
  }
} finally {
  await browser?.close();
  if (!process.env.APM_KEEP_BUILD) fs.rmSync(work, { recursive: true, force: true });
}
if (failures.length) { console.error(`Page errors:\n${[...new Set(failures)].join("\n")}`); process.exit(1); }
