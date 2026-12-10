// ESLint flat config. One named block per directory so each follow-up child
// (#332 workflow/bin/scripts, #333 server/shared/client/test, #334 repository
// constraints) edits only its own block. Rules start from the recommended sets;
// a rule that fails on today's code is turned off in its block with the reason
// and the child that turns it back on.
import { builtinModules } from "node:module";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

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
    ignores: ["node_modules/", ".worktrees/", ".apm/", "docs/"],
  },
  // Core recommended rules run on JS and TS alike; typescript-eslint's
  // eslint-recommended entry (inside tsRecommended) then turns off the core
  // rules TypeScript itself covers (no-undef and similar) for TS files.
  { name: "js-recommended", files: [JS, TS], ...js.configs.recommended },
  ...tsRecommended,

  {
    // Node ESM: the apm-flow kit, its CLI and release scripts, and root *.mjs
    // (this config). Node globals, ES modules. Tightened in #332.
    name: "node-esm (workflow, bin, scripts, root)",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "scripts/**/*.mjs", "*.mjs"],
    languageOptions: { globals: globals.node, sourceType: "module" },
    rules: {
      // Off because they fail on today's code (no-empty 53, no-unused-vars 22,
      // no-fallthrough 4, no-useless-escape 1); #332 fixes them and turns them on.
      "no-empty": "off",
      "no-unused-vars": "off",
      "no-fallthrough": "off",
      "no-useless-escape": "off",
    },
  },
  {
    // Node + TypeScript: the Paseo plugin's server side, including the plain-JS
    // server/paseo-connect.mjs and its .d.mts. Tightened in #333.
    name: "node-ts (server)",
    files: ["server/**/*.{ts,mts,mjs}", "index.server.ts"],
    languageOptions: { globals: globals.node },
    rules: {
      // Off because they fail on today's code (no-explicit-any 7, no-unused-vars 1,
      // no-empty 3); #333 fixes them and turns them on.
      "no-empty": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    // shared/ is plain TS and .mjs plus .d.mts declarations. It loads in both
    // the server (Node) and the client, so Node globals are what the issue
    // asks for here; #334 enforces that it stays free of runtime-specific APIs.
    name: "shared",
    files: ["shared/**/*.{ts,mts,mjs}"],
    languageOptions: { globals: globals.node },
    rules: {
      // Off because they fail on today's code (1 each); #333 fixes them and turns them on.
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    // Browser / React Native + React: the plugin's panel UI. The react-hooks
    // plugin is registered here; #333 turns its rules on.
    name: "client (react)",
    files: ["client/**/*.{ts,tsx}", "index.client.tsx"],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { "react-hooks": reactHooks },
    // Six client files carry react-hooks/exhaustive-deps disable comments that
    // are unused until the plugin's rules are on (#333), which turns this back on.
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: {
      // Off because they fail on today's code (no-unused-vars 2, no-empty 1);
      // #333 fixes them and turns them on.
      "no-empty": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    // node:test suites and helpers, run under Node. Tightened in #333.
    name: "node-test (test)",
    files: ["test/**/*.{ts,mts,mjs}"],
    languageOptions: { globals: globals.node },
    rules: {
      // Off because they fail on today's code (no-unused-vars 17, no-regex-spaces 3);
      // #333 fixes them and turns them on.
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "no-regex-spaces": "off",
    },
  },
];

// ---------------------------------------------------------------------------
// Repository constraints (#334). Flat config does not merge a rule's options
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
const bans = (names, message, extra = {}) => ({
  paths: bothForms(names).map((name) => ({ name, message, ...extra })),
  patterns: [{ group: bothForms(names).map((n) => `${n}/*`), message, ...extra }],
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
// Tests must not open real sockets (#279); `import type` is fine.
const testBans = bans(
  ["net", "http", "https", "dgram", "tls", "http2"],
  "Tests do not use real network modules; type-only imports are fine.",
  { allowTypeImports: true },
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
// Paseo evaluates the bundled plugin from memory, where import.meta has no file URL (#50).
const noImportMetaPath = [
  {
    selector:
      "MemberExpression[object.type='MetaProperty'][property.name=/^(dirname|filename|url)$/]:not(CallExpression[callee.name='moduleDir'] MemberExpression)",
    message:
      "The in-memory plugin bundle has no import.meta file URL: locate files through moduleDir(import.meta.url) in server/stats.ts.",
  },
];
const syntax = (...parts) => ["error", ...parts.flat()];

for (const block of [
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
    rules: { "@typescript-eslint/no-restricted-imports": imports(), "no-restricted-syntax": syntax(noConsoleLog) },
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
      "@typescript-eslint/no-restricted-imports": imports(clientBans),
      "no-restricted-syntax": syntax(noConsoleLog, noImportMetaPath),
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
