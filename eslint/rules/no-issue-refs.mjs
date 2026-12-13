// Comments describe the code as it is. History and issue numbers belong in the commit message and the PR.
// An issue reference (`#123`) in a comment is reported unless it sits inside a backtick span (a format example).
const MESSAGE =
  "Issue references do not belong in comments: history and issue numbers go in the commit message and the PR. Keep only the non-obvious why, or delete the comment. Put a format example in backticks.";

// Blank backtick spans without moving any index; a span may run across newlines.
function blankBackticks(text) {
  return text.replace(/`[^`]*`/g, (span) => span.replace(/[^\n]/g, " "));
}

// A block comment stands alone; consecutive `//` comments on adjacent lines are one run, so a backtick span can wrap.
function groupComments(comments) {
  const groups = [];
  for (const comment of comments) {
    const last = groups.at(-1)?.at(-1);
    if (comment.type === "Line" && last?.type === "Line" && last.loc.end.line + 1 === comment.loc.start.line) {
      groups.at(-1).push(comment);
    } else {
      groups.push([comment]);
    }
  }
  return groups;
}

export default {
  meta: { type: "problem", schema: [], messages: { issueRef: MESSAGE } },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        const comments = sourceCode.getAllComments().filter((c) => c.type !== "Shebang");
        for (const group of groupComments(comments)) {
          // Join the group's text, one newline between comments, remembering where each comment's text starts.
          let joined = "";
          const starts = [];
          for (const comment of group) {
            starts.push(joined.length);
            joined += `${comment.value}\n`;
          }
          for (const match of blankBackticks(joined).matchAll(/#\d+/g)) {
            let k = starts.length - 1;
            while (starts[k] > match.index) k -= 1;
            // A comment's value starts after its two-character opener (`//` or `/*`).
            const start = group[k].range[0] + 2 + (match.index - starts[k]);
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
