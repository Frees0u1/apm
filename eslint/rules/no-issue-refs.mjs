// Comments describe the code as it is. History and issue numbers belong in the commit message and the PR.
// An issue reference (`#123`) in a comment is reported unless it sits inside a backtick span (a format example).
const MESSAGE =
  "Issue references do not belong in comments: history and issue numbers go in the commit message and the PR. Keep only the non-obvious why, or delete the comment. Put a format example in backticks.";

// Blank out backtick spans (they may run across the lines of a block comment) without moving any index.
function blankBackticks(text) {
  return text.replace(/`[^`]*`/g, (span) => span.replace(/[^\n]/g, " "));
}

export default {
  meta: { type: "problem", schema: [], messages: { issueRef: MESSAGE } },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (comment.type === "Shebang") continue;
          const scrubbed = blankBackticks(comment.value);
          for (const match of scrubbed.matchAll(/#\d+/g)) {
            // A comment's value starts after its two-character opener (`//` or `/*`).
            const start = comment.range[0] + 2 + match.index;
            context.report({
              messageId: "issueRef",
              loc: { start: sourceCode.getLocFromIndex(start), end: sourceCode.getLocFromIndex(start + match[0].length) },
            });
          }
        }
      },
    };
  },
};
