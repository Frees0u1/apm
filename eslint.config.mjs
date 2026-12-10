// ESLint flat config. One named block per directory so each follow-up child
// (#332 workflow/bin/scripts, #333 server/shared/client/test, #334 repository
// constraints) edits only its own block. Rules start from the recommended sets;
// a rule that fails on today's code is turned off in its block with the reason
// and the child that turns it back on.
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

export default [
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
    // (this config). Node globals, ES modules. Baseline correctness rules are
    // errors here (#332).
    name: "node-esm (workflow, bin, scripts, root)",
    files: ["workflow/**/*.mjs", "bin/**/*.mjs", "scripts/**/*.mjs", "*.mjs"],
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
      // An empty `catch {}` is a deliberate "ignore the failure" in this code.
      "no-empty": ["error", { allowEmptyCatch: true }],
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
    // asks for here; #334 enforces that it stays free of runtime-specific APIs.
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
      // The React-Compiler rules of plugin v7's recommended set (refs, purity,
      // set-state-in-effect: ~107 hits) can only be satisfied by restructuring
      // components (lazy ref init, effect-driven state), which changes
      // behaviour; they are off here and tracked in a follow-up issue.
      "react-hooks/refs": "off",
      "react-hooks/purity": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    // node:test suites and helpers, run under Node.
    name: "node-test (test)",
    files: ["test/**/*.{ts,mts,mjs}"],
    languageOptions: { globals: globals.node },
  },
  {
    // Baseline correctness for server/, shared/, client/ and test/ (#333).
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
