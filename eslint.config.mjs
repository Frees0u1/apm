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
