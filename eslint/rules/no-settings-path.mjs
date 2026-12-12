// A provider settings file (settings.json, settings.local.json) has one writer: confineWorktree in
// workflow/lib/engine/confine.mjs writes <provider>/settings.local.json, workflow/lib/hooks.mjs writes the hook settings.json.
// Anywhere else, a string that names such a file is a second writer in the making: read the path from the adapter instead.
// Reported: a string literal, or a template-literal part, holding a `settings.json` or `settings.local.json` path segment.
// `agy-settings.json` does not match: the segment must start the string or follow a slash.
const SETTINGS = /(^|[/\\])settings(\.local)?\.json\b/;
const MESSAGE =
  "Settings file path: provider settings are written only by confineWorktree (workflow/lib/engine/confine.mjs) and the hook settings only by workflow/lib/hooks.mjs. Read the path from the adapter: providerFor(id).localProfile / settingsFiles, or resolveProvider(...).hookSettings.";

export default {
  meta: { type: "problem", schema: [], messages: { settingsPath: MESSAGE } },
  create: (context) => ({
    Literal: (node) => {
      if (typeof node.value === "string" && SETTINGS.test(node.value)) context.report({ node, messageId: "settingsPath" });
    },
    TemplateElement: (node) => {
      if (SETTINGS.test(node.value.cooked ?? "")) context.report({ node, messageId: "settingsPath" });
    },
  }),
};
