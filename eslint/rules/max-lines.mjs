// A source file over the limit is a sign it holds more than one responsibility. The core `max-lines` rule cannot say
// what to do about it, so this one does: split by responsibility. Files that were already over the limit when the rule
// landed are pinned at their length in eslint.config.mjs (MAX_LINES_PINS), a ratchet that only goes down.

// The number of lines as `wc -l` counts them: the empty string after a trailing newline is not a line.
export function countLines(text) {
  if (text === "") return 0;
  const n = text.split(/\r\n|\r|\n/).length;
  return /(\r\n|\r|\n)$/.test(text) ? n - 1 : n;
}

export default {
  meta: {
    type: "suggestion",
    schema: [{ type: "object", properties: { max: { type: "integer", minimum: 1 } }, required: ["max"], additionalProperties: false }],
    messages: {
      tooLong:
        "File has {{count}} lines, the limit is {{max}}. Split it by responsibility into smaller modules; do not compress code to fit.",
    },
  },
  create: (context) => ({
    "Program:exit": (node) => {
      const count = countLines(context.sourceCode.getText());
      const { max } = context.options[0];
      if (count > max) context.report({ node, loc: { line: 1, column: 0 }, messageId: "tooLong", data: { count, max } });
    },
  }),
};
