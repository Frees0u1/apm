// ESLint flat config. One named block per directory, so a change to one
// directory's rules edits only its own block. Rules start from the recommended
// sets; a rule that fails on today's code is turned off in its block with the reason.
import { builtinModules } from "node:module";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import disableNeedsReason from "./eslint/rules/disable-needs-reason.mjs";
import noIssueRefs from "./eslint/rules/no-issue-refs.mjs";
import noSilentCatch from "./eslint/rules/no-silent-catch.mjs";
import noFallbackCatch from "./eslint/rules/no-fallback-catch.mjs";
import noProviderBranch from "./eslint/rules/no-provider-branch.mjs";
import maxLines from "./eslint/rules/max-lines.mjs";
import noSettingsPath from "./eslint/rules/no-settings-path.mjs";
import noDirectWrite from "./eslint/rules/no-direct-write.mjs";
import noStateFs from "./eslint/rules/no-state-fs.mjs";
import noStyleLiteral from "./eslint/rules/no-style-literal.mjs";
import noUiLiteral from "./eslint/rules/no-ui-literal.mjs";
import noInlineFirstLine from "./eslint/rules/no-inline-first-line.mjs";
import noInlineShortSha from "./eslint/rules/no-inline-short-sha.mjs";
import noInlineUtcDay from "./eslint/rules/no-inline-utc-day.mjs";
import noInlineSameName from "./eslint/rules/no-inline-same-name.mjs";
import noInlineLabelNames from "./eslint/rules/no-inline-label-names.mjs";
import tempDirCleanup from "./eslint/rules/temp-dir-cleanup.mjs";
import timerNeedsHandle from "./eslint/rules/timer-needs-handle.mjs";
import effectNeedsCleanup from "./eslint/rules/effect-needs-cleanup.mjs";
import effectNeedsDeps from "./eslint/rules/effect-needs-deps.mjs";

// The repository's own rules (eslint/rules/), registered as plugin `apm`.
const apm = {
  rules: {
    "no-issue-refs": noIssueRefs,
    "disable-needs-reason": disableNeedsReason,
    "no-silent-catch": noSilentCatch,
    "no-fallback-catch": noFallbackCatch,
    "no-provider-branch": noProviderBranch,
    "max-lines": maxLines,
    "no-settings-path": noSettingsPath,
    "no-direct-write": noDirectWrite,
    "no-state-fs": noStateFs,
    "no-style-literal": noStyleLiteral,
    "no-ui-literal": noUiLiteral,
    "temp-dir-cleanup": tempDirCleanup,
    "timer-needs-handle": timerNeedsHandle,
    "effect-needs-cleanup": effectNeedsCleanup,
    "effect-needs-deps": effectNeedsDeps,
    "no-inline-first-line": noInlineFirstLine,
    "no-inline-short-sha": noInlineShortSha,
    "no-inline-utc-day": noInlineUtcDay,
    "no-inline-same-name": noInlineSameName,
    "no-inline-label-names": noInlineLabelNames,
  },
};

// File-size ratchet: no source file is longer than MAX_LINES. The files that were over it when the rule landed are
// pinned at their length here. A pin may only be lowered, in the same change that shrinks the file; delete the entry
// once the file is under MAX_LINES. test/scans/lint-rules.test.mjs fails on a pin above the file's real length.
export const MAX_LINES = 1000;
export const MAX_LINES_PINS = {};

const TS = "**/*.{ts,tsx,mts}";
const JS = "**/*.{js,mjs,cjs}";

// typescript-eslint's recommended set, scoped to TS files only.
const tsRecommended = tseslint.configs.recommended.map((c) => ({
  ...c,
  files: [TS],
}));

const configs = [
  {
    name: "ignores",
    // .github/modernize/: a local agent tool's runtime directory (its own .gitignore covers everything in it);
    // never committed, so CI never sees it, but a maintainer's machine does and lint must not fail on it.
    ignores: ["node_modules/", ".worktrees/", ".apm/", "docs/", ".github/modernize/"],
  },
  // Core recommended rules run on JS and TS alike; typescript-eslint's
  // eslint-recommended entry (inside tsRecommended) then turns off the core
  // rules TypeScript itself covers (no-undef and similar) for TS files.
  { name: "js-recommended", files: [JS, TS], ...js.configs.recommended },
  ...tsRecommended,

  {
    // Node ESM: the apm-flow kit, its CLI and release scripts, and root *.mjs
    // (this config). Node globals, ES modules. Baseline correctness rules are
    // errors here.
    name: "node-esm (workflow, bin, scripts, root)",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "scripts/**/*.mjs", "eslint/**/*.mjs", "*.mjs"],
    languageOptions: { globals: globals.node, sourceType: "module" },
    rules: {
      // `const { a, ...rest } = o` drops `a` on purpose; that is not an unused variable.
      "no-unused-vars": ["error", { ignoreRestSiblings: true }],
      "no-undef": "error",
      "no-fallthrough": "error",
      "no-shadow-restricted-names": "error",
      "no-useless-escape": "error",
      // `x == null` / `x != null` deliberately matches both null and undefined;
      // every other comparison must be strict.
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-empty": "error",
    },
  },
  {
    // Node + TypeScript: the Paseo plugin's server side, including the plain-JS
    // server/paseo-connect.mjs and its .d.mts.
    name: "node-ts (server)",
    files: ["server/**/*.{ts,mts,mjs}", "index.server.ts"],
    languageOptions: { globals: globals.node },
  },
  {
    // shared/ is plain TS and .mjs plus .d.mts declarations. It loads in both
    // the server (Node) and the client, so Node globals are what the issue
    // asks for here; the constraints blocks below keep it free of runtime-specific APIs.
    name: "shared",
    files: ["shared/**/*.{ts,mts,mjs}"],
    languageOptions: { globals: globals.node },
  },
  {
    // Browser / React Native + React: the plugin's panel UI. Unused
    // eslint-disable directives are reported (the default), so a stale
    // react-hooks disable comment fails the lint.
    name: "client (react)",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      // The React-Compiler rules of plugin v7's recommended set.
      "react-hooks/refs": "error",
      "react-hooks/purity": "error",
      "react-hooks/set-state-in-effect": "error",
    },
  },
  {
    // node:test suites and helpers, run under Node.
    name: "node-test (test)",
    files: ["test/**/*.{ts,mts,mjs}"],
    languageOptions: { globals: globals.node },
  },
  {
    // Baseline correctness for server/, shared/, client/ and test/.
    // Most of these are already errors in the recommended sets; they are listed
    // so the intent is visible. no-undef stays on for .mjs files and is off for
    // TS files (typescript-eslint's recommendation: tsc reports undefined names).
    name: "baseline (server, shared, client, test)",
    files: [
      "server/**/*.{ts,mts,mjs}",
      "index.server.ts",
      "shared/**/*.{ts,mts,mjs}",
      "client/**/*.{ts,tsx}",
      "index.client.tsx",
      "test/**/*.{ts,mts,mjs}",
    ],
    rules: {
      // `== null` / `!= null` is the idiom for "null or undefined" and stays
      // allowed; every other loose comparison is an error.
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-fallthrough": "error",
      "no-shadow-restricted-names": "error",
      "no-empty": "error",
      "no-regex-spaces": "error",
      "no-unused-vars": "error",
    },
  },
  {
    // The typescript-eslint rules for the same directories. A leading
    // underscore marks an intentionally unused binding.
    name: "baseline (typescript)",
    files: [
      "server/**/*.{ts,mts}",
      "index.server.ts",
      "shared/**/*.{ts,mts}",
      "client/**/*.{ts,tsx}",
      "index.client.tsx",
      "test/**/*.{ts,mts}",
    ],
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // Type-aware rules need type information, which tsconfig.json only provides
    // for **/*.ts and **/*.tsx. The .mjs/.mts files (shared/*.mjs,
    // server/paseo-connect.mjs, test/*.mjs, the .d.mts declarations) are not in
    // the TypeScript project, so they get no type-aware rule.
    name: "type-aware (ts, tsx)",
    files: [
      "server/**/*.{ts,tsx}",
      "index.server.ts",
      "shared/**/*.{ts,tsx}",
      "client/**/*.{ts,tsx}",
      "index.client.tsx",
      "test/**/*.{ts,tsx}",
    ],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          // node:test registers a test and returns a promise the runner tracks
          // itself; awaiting each top-level test() would change nothing.
          allowForKnownSafeCalls: [
            { from: "package", package: "node:test", name: ["test", "it", "describe", "suite"] },
          ],
        },
      ],
    },
  },
];

// ---------------------------------------------------------------------------
// Repository constraints. Flat config does not merge a rule's options
// across blocks: the last block that matches a file wins. So every block below
// composes its complete `no-restricted-imports` / `no-restricted-syntax`
// options from the same parts, and none of the blocks above sets these rules.
// ---------------------------------------------------------------------------

// Bare names of Node built-ins (internal `_`-names and the `node:`-only ones left out).
const BARE = builtinModules.filter((m) => !m.startsWith("_") && !m.includes(":"));
const bareImports = {
  paths: BARE.map((name) => ({ name, message: `Import "node:${name}" with the node: prefix.` })),
  patterns: [{ group: BARE.map((name) => `${name}/*`), message: "Import Node built-ins with the node: prefix." }],
};
// Everything Node: shared/ is bundled for the client, which refuses any Node module.
const nodeImports = {
  paths: [],
  patterns: [{ group: ["node:*"], message: "shared/ loads in the client bundle: no Node built-ins. Put Node code in server/." }],
};
const bothForms = (names) => names.flatMap((n) => [n, `node:${n}`]);
const bans = (names, message, extra = {}, forms = bothForms) => ({
  paths: forms(names).map((name) => ({ name, message, ...extra })),
  patterns: [{ group: forms(names).map((n) => `${n}/*`), message, ...extra }],
});
const imports = (...parts) => [
  "error",
  {
    paths: [bareImports, ...parts].flatMap((p) => p.paths),
    patterns: [bareImports, ...parts].flatMap((p) => p.patterns),
  },
];

const clientBans = bans(
  ["child_process", "net", "http", "https", "dgram", "tls"],
  "The client runs in a browser or React Native: no network or process modules.",
);
const clientSubscriptionBan = {
  paths: [
    {
      name: "@getpaseo/plugin/client",
      importNames: ["useSubscription"],
      message: "Use useBoardSubscription from ./board-subscription instead of useSubscription directly.",
    },
  ],
  patterns: [],
};
// Tests must not open real sockets; `import type` is fine.
// allowTypeImports goes on the node: forms only: typescript-eslint skips the whole check for a type import whose
// source is in that set, which would let `import type … from "http"` past the node: prefix rule in bareImports.
const testBans = bans(
  ["net", "http", "https", "dgram", "tls", "http2"].map((n) => `node:${n}`),
  "Tests do not use real network modules; type-only imports are fine.",
  { allowTypeImports: true },
  (names) => names,
);

const NODE_SPEC = `^(node:|(${BARE.join("|")})(/|$))`.replaceAll("/", "\\/");
const dynamicNodeImports = [
  {
    selector: `ImportExpression[source.value=/${NODE_SPEC}/]`,
    message: "shared/ loads in the client bundle: no Node built-ins, not even dynamically.",
  },
  {
    selector: `CallExpression[callee.name='require'][arguments.0.value=/${NODE_SPEC}/]`,
    message: "shared/ loads in the client bundle: no Node built-ins, not even through require.",
  },
];
const noConsoleLog = [
  {
    selector: "CallExpression[callee.object.name='console'][callee.property.name='log']",
    message: "Library code does not use console.log; bin/ and scripts/ may.",
  },
];
// Paseo evaluates the bundled plugin from memory, where import.meta has no file URL.
// Exempt: import.meta.url as a direct argument of moduleDir(...), or as a branch of a conditional that is the
// argument (server/stats.ts passes `"url" in opts ? opts.url : import.meta.url`). Wrapping it in another call
// (fileURLToPath(import.meta.url)) throws before moduleDir runs, so that stays an error.
const IMPORT_META_PATH = "/^(dirname|filename|url)$/";
const noImportMetaPath = [
  {
    selector: `MemberExpression[object.type='MetaProperty'][property.name=${IMPORT_META_PATH}]:not(CallExpression[callee.name='moduleDir'] > MemberExpression, CallExpression[callee.name='moduleDir'] > ConditionalExpression > MemberExpression)`,
    message:
      "The in-memory plugin bundle has no import.meta file URL: locate files through moduleDir(import.meta.url) in server/stats.ts.",
  },
  {
    selector: `VariableDeclarator[init.type='MetaProperty'] > ObjectPattern > Property[key.name=${IMPORT_META_PATH}]`,
    message: "The in-memory plugin bundle has no import.meta file URL: do not destructure paths from import.meta.",
  },
];
// Press feedback is the snap scale (client/kit.tsx Press), never a fade: an `opacity` that depends on `pressed` fails.
const noPressOpacity = [
  {
    selector: "Property[key.name='opacity'] :matches(Identifier[name='pressed'], MemberExpression[property.name='pressed'])",
    message: "Do not fade a pressed control: use Press from client/kit.tsx (snap scale, hover, focus ring).",
  },
  {
    // `pressed && { opacity: .85 }`, `pressed ? { opacity: .85 } : null`: the opacity sits in a branch that tests pressed.
    selector: ":matches(LogicalExpression, ConditionalExpression):has(:matches(Identifier[name='pressed'], MemberExpression[property.name='pressed'])) Property[key.name='opacity']",
    message: "Do not fade a pressed control: use Press from client/kit.tsx (snap scale, hover, focus ring).",
  },
  {
    // An opacity worked out from pressed first, then used: `const o = pressed ? .85 : 1`.
    selector: "VariableDeclarator[id.name=/[oO]pacity/]:has(:matches(Identifier[name='pressed'], MemberExpression[property.name='pressed']))",
    message: "Do not fade a pressed control: use Press from client/kit.tsx (snap scale, hover, focus ring).",
  },
];
// The engine backends (workflow/lib/engine/backends/) are adapters: they import nothing from workflow/lib/engine/
// except models.mjs. `../../…` paths (server/paseo-connect.mjs) go further up and stay allowed.
const backendBans = {
  paths: [],
  patterns: [
    {
      regex: "^\\.\\./(?!models\\.mjs$)[^/]+$",
      message: "Engine backends import only ../models.mjs from workflow/lib/engine/. Pass what else a backend needs in through its arguments.",
    },
  ],
};
// The broker modules (broker*.mjs) and policy.mjs are pure: no file, process or host access. Fix the cause, not the import: the caller
// passes the host facts in (ctx for the broker, vars for the policy; engine/permissions.mjs hostContext builds them).
const PURE_MESSAGE =
  "The broker modules and policy.mjs do no IO. Read it in the caller and pass it in: through ctx (broker) or vars (policy); see hostContext in engine/permissions.mjs.";
const pureBans = bans(["fs", "child_process", "os"], PURE_MESSAGE);
const noProcess = [{ selector: "Identifier[name='process']", message: PURE_MESSAGE }];
// The engine never waits (workflow/spec/engine.md): the host re-ticks, locked() retries locks.
const ENGINE_WAIT =
  "The engine never waits: return and let server/engine-host.ts tick again; for a lock retry use locked() from workflow/lib/engine/store.mjs.";
const TIMER_NAMES = "/^(setTimeout|setInterval|setImmediate)$/";
const noEngineTimers = [
  {
    // yieldToEventLoop (tick.mjs) is the one exception: it waits for nothing, it lets the timers that are due run.
    selector: `CallExpression[callee.name=${TIMER_NAMES}]:not(FunctionDeclaration[id.name='yieldToEventLoop'] CallExpression)`,
    message: ENGINE_WAIT,
  },
  {
    selector: `CallExpression[callee.type='MemberExpression'][callee.object.name=/^(globalThis|global)$/][callee.property.name=${TIMER_NAMES}]`,
    message: ENGINE_WAIT,
  },
  {
    selector: "CallExpression[callee.object.name='Atomics'][callee.property.name='wait']:not(FunctionDeclaration[id.name='locked'] CallExpression)",
    message: ENGINE_WAIT,
  },
];
const engineTimerImports = bans(["timers", "timers/promises"], ENGINE_WAIT);
const syntax = (...parts) => ["error", ...parts.flat()];

for (const block of [
  {
    // One rule ID per rule merges across blocks, so a single block covers every linted file.
    name: "apm: no issue refs, disable needs reason, no silent catch",
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts}"],
    plugins: { apm },
    rules: { "apm/no-issue-refs": "error", "apm/disable-needs-reason": "error", "apm/no-silent-catch": "error" },
  },
  {
    // Its own block: the adapters and the registry table are exempt, and an ignore here must not touch the other rules.
    name: "apm: no provider branch",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs"],
    ignores: ["workflow/lib/providers/**", "workflow/lib/providers.mjs"],
    plugins: { apm },
    rules: { "apm/no-provider-branch": "error" },
  },
  {
    // Its own block: the adapter path tables and the two settings writers are exempt.
    name: "apm: no settings path",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "server/**/*.{ts,mts,mjs}", "index.server.ts", "shared/**/*.{ts,mts,mjs}", "scripts/**/*.{mjs,ts,tsx}"],
    ignores: ["workflow/lib/providers/**", "workflow/lib/providers.mjs", "workflow/lib/engine/confine.mjs", "workflow/lib/hooks.mjs"],
    plugins: { apm },
    rules: { "apm/no-settings-path": "error" },
  },
  {
    // Its own block: only atomic-write.mjs and the recorded allowlist of non-shared or special-flag writers may call writeFileSync.
    name: "apm: no direct write",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs"],
    ignores: [
      "workflow/lib/atomic-write.mjs",
      "workflow/lib/mutex.mjs", // exclusive wx lockfile creation and stale takeover
      "workflow/lib/permissions.mjs", // create-if-absent (wx) initial permission profile
      "workflow/lib/github.mjs", // private temporary payload file inside mkdtempSync for gh --input
      "workflow/lib/prassets.mjs", // files inside a throwaway mkdtempSync git checkout before pushing pr-assets
      "workflow/lib/engine/state/activity.mjs", // writes to an open fd with fsyncSync before inventory check and rename
      "workflow/lib/engine/state/files.mjs", // hard-link / newer-timestamp swap during legacy run migration
    ],
    plugins: { apm },
    rules: { "apm/no-direct-write": "error" },
  },
  {
    // Its own block: the files backend and its helpers are the one place that builds a path under the state directory.
    name: "apm: no state fs",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs"],
    ignores: ["workflow/lib/engine/state/**", "workflow/lib/engine/store.mjs", "workflow/lib/state.mjs"],
    plugins: { apm },
    rules: { "apm/no-state-fs": "error" },
  },
  {
    // Its own block: client/tokens.ts defines the values and is the one exempt file.
    name: "apm: no style literal",
    files: ["client/**/*.{ts,tsx}"],
    ignores: ["client/tokens.ts"],
    plugins: { apm },
    rules: { "apm/no-style-literal": "error" },
  },
  {
    // Its own block: client/i18n/ holds the catalogs, the one place user-visible text is written as a literal.
    name: "apm: no ui literal",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    ignores: ["client/i18n/**"],
    plugins: { apm },
    rules: { "apm/no-ui-literal": "error" },
  },
  {
    // Temporary state is cleaned up on every path. Runtime code and scripts/ (a script that needs a signal
    // handler keeps it next to the try); test/ fixtures clean up in their own after hooks.
    name: "apm: temp dir cleanup, timer needs handle",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "scripts/**/*.mjs", "server/**/*.{ts,mts,mjs}", "index.server.ts", "shared/**/*.{ts,mts,mjs}", "client/**/*.{ts,tsx}"],
    plugins: { apm },
    rules: { "apm/temp-dir-cleanup": "error", "apm/timer-needs-handle": "error" },
  },
  {
    // Shared helpers (shared/helpers.mjs) instead of the inline forms; each rule has its own ID so a suppression stays separate.
    name: "apm: no inline first line, short sha, utc day",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "server/**/*.{ts,mts,mjs}", "index.server.ts", "shared/**/*.{ts,mts,mjs}", "client/**/*.{ts,tsx}", "index.client.tsx", "scripts/**/*.{mjs,ts,tsx}"],
    ignores: ["shared/helpers.mjs"],
    plugins: { apm },
    rules: { "apm/no-inline-first-line": "error", "apm/no-inline-short-sha": "error", "apm/no-inline-utc-day": "error", "apm/no-inline-same-name": "error" },
  },
  {
    name: "apm: no inline label names",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "server/**/*.{ts,mts,mjs}", "index.server.ts", "shared/**/*.{ts,mts,mjs}", "client/**/*.{ts,tsx}", "index.client.tsx", "scripts/**/*.{mjs,ts,tsx}"],
    ignores: ["shared/queue-order.mjs"],
    plugins: { apm },
    rules: { "apm/no-inline-label-names": "error" },
  },
  {
    // Runtime code only: a `.catch` that just returns a fallback says why with `ignore()`. test/ and scripts/ are out of scope.
    name: "apm: no fallback catch",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "server/**/*.{ts,mts,mjs}", "index.server.ts", "shared/**/*.{ts,mts,mjs}", "client/**/*.{ts,tsx}"],
    plugins: { apm },
    rules: { "apm/no-fallback-catch": "error" },
  },
  {
    name: "apm: effect needs cleanup",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    plugins: { apm },
    rules: { "apm/effect-needs-cleanup": "error" },
  },
  {
    name: "apm: effect needs deps",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    plugins: { apm },
    rules: { "apm/effect-needs-deps": "error" },
  },
  {
    // Control flow: a branch that returns needs no `else`, an `if` alone in an `else` is an `else if`, and callbacks
    // nest at most four deep. Today's code has no violation of these three.
    name: "quality: flat control flow",
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts}"],
    rules: {
      "no-else-return": ["error", { allowElseIf: false }],
      "no-lonely-if": "error",
      "max-nested-callbacks": ["error", 4],
    },
  },
  {
    // Size of one function: nesting depth, branch count, nested ternaries and parameter count. Tests are exempt.
    // The sites that were over these limits when the rules landed are recorded in eslint-suppressions.json; that
    // count per file only goes down (`npx eslint . --prune-suppressions` after a fix). Split by job: a lookup table
    // for a chain keyed on one value, early returns for guard clauses, an options object for many parameters.
    name: "quality: function size",
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts}"],
    ignores: ["test/**"],
    rules: {
      "max-depth": ["error", 4],
      complexity: ["error", 20],
      "no-nested-ternary": "error",
      "max-params": ["error", 5],
    },
  },
  {
    // Every linted source file except tests; the pins below come after and override the limit per file.
    name: "apm: max lines",
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts}"],
    ignores: ["test/**"],
    plugins: { apm },
    rules: { "apm/max-lines": ["error", { max: MAX_LINES }] },
  },
  ...Object.entries(MAX_LINES_PINS).map(([file, max]) => ({
    name: `apm: max lines pin (${file})`,
    files: [file],
    plugins: { apm },
    rules: { "apm/max-lines": ["error", { max }] },
  })),
  {
    name: "constraints: node: prefix everywhere",
    files: ["**/*.{js,mjs,cjs,ts,tsx,mts}"],
    // The plugin is registered here for JS files too: the recommended set above covers TS only.
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: { "@typescript-eslint/no-restricted-imports": imports() },
  },
  {
    name: "constraints: workflow/lib",
    files: ["workflow/lib/**/*.mjs"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(),
      "no-restricted-syntax": syntax(noConsoleLog),
    },
  },
  {
    name: "constraints: workflow/lib/engine",
    files: ["workflow/lib/engine/**/*.mjs"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(engineTimerImports),
      "no-restricted-syntax": syntax(noConsoleLog, noEngineTimers),
    },
  },
  {
    // After the engine block: it also covers the backends, and the last matching block's options win.
    name: "constraints: engine backends",
    files: ["workflow/lib/engine/backends/**/*.mjs"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(engineTimerImports, backendBans),
      "no-restricted-syntax": syntax(noConsoleLog, noEngineTimers),
    },
  },
  {
    name: "constraints: pure broker, policy and provider adapters",
    files: ["workflow/lib/broker*.mjs", "workflow/lib/policy.mjs", "workflow/lib/providers/**/*.mjs"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(pureBans),
      "no-restricted-syntax": syntax(noConsoleLog, noProcess),
    },
  },
  {
    name: "constraints: server",
    files: ["server/**/*.{ts,mts,mjs}", "index.server.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath),
    },
  },
  {
    name: "constraints: shared",
    files: ["shared/**/*.{ts,mts,mjs}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(nodeImports),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath, dynamicNodeImports),
    },
  },
  {
    // Declaration files may hold type-only Node imports.
    name: "constraints: shared declarations",
    files: ["shared/**/*.d.{ts,mts}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath),
    },
  },
  {
    name: "constraints: client",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(clientBans, clientSubscriptionBan),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath, noPressOpacity),
    },
  },
  {
    // After the client block: client/board-subscription.ts is the one wrapper allowed to import useSubscription.
    name: "constraints: client board subscription",
    files: ["client/board-subscription.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": imports(clientBans),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath, noPressOpacity),
    },
  },
  {
    name: "constraints: test",
    files: ["test/**/*.{ts,mts,mjs}"],
    rules: { "@typescript-eslint/no-restricted-imports": imports(testBans) },
  },
]) {
  configs.push(block);
}

export default configs;
