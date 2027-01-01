# Recently merged on a phone

Compact layout for #2776. A maintainer can scan two PR titles and start a follow-up without opening GitHub.

## Reading order

Keep **Recently merged › Collapse or expand** and the group from [Board design §2.3](../design.md#23-for-you-formerly-reviews). Use the compact layout only when `useUi().compact` is true. Keep the wide layout, including its single title line.

**Recently merged row › Open merged PR on GitHub** has two links to the same PR.

1. Give the title the full width. Use the system font, `type.title` (14/20), weight 600 and `foreground`. Allow two lines. Break long words and show an ellipsis at the end of line two if necessary.
2. Start the second link with the PR number, the optional agent prefix, a middle dot and the age. Use muted `type.meta` (12/16) and tabular figures. Separate items by 8 px.
3. Below that line, show commits, additions and deletions in that order. Keep the commit icon muted. Use plus with `statusSuccess` and minus with `statusDanger`. Keep each icon with its count, 2 px apart. Leave 8 px between facts.
4. After another 8 px, show priority, Epic and the rework count with its return arrow. Use borderless pills with the `border` color as their fill, 4 px on each side and 4 px between tags. Use 12/16 medium text in `foreground`. These tags belong to the link. They have no action of their own.

Move only the leading markers that `LEADING_AGENT_PREFIX` in `shared/intake.mjs` recognizes. Each marker names a known agent with an optional `:model`, such as `[codex]` or `[agy:gemini]`. Keep other bracketed text such as `[iOS]` and `[WIP]` in the title. If the title contains only markers, keep them in place. Keep an unprefixed title intact. If the title is absent, use the PR number as the title. Keep the complete original string in both accessible names and the Follow-up form. Omit absent facts. Allow the facts and tags to wrap in groups, then between items. Let the row grow if necessary.

**Recently merged row › Follow-up** sits to the right of the second link, 8 px away. Use the plus icon, a 13 px semibold label, 12 px side padding and a 6 px control radius. Use `border` for the 1 px outline and `surface0` for the fill. Keep its PR-specific label and its separate action.

## Space and interaction

- Use 16 px side padding and 4 px above and below each row. Keep a 1 px divider between rows. Add no gap between the two link boxes.
- On touch, keep each link and the button at least 44 × 44 px. Align the title to the bottom with a 2 px inset. Start the facts 4 px below their top edge. This leaves 6 px between text blocks and 4 px between fact lines.
- Keep **Recently merged pager › Newer or older merges** at the right. Two 44 × 44 buttons share a 44 px bar below a 1 px divider. Keep two PRs per page and the current disabled states.
- Keep the focus ring and the order of the title, facts and Follow-up. Enter must open the same PR as a click. Retain the existing press feedback and collapse transition. With reduced motion, omit travel and scale. Paging needs no new motion.

At 390 px, the sample with all tags takes 96 px. The short row takes 96 px plus its divider. The two rows and pager take 238 px from the first row to the bottom of the pager. The previous layout took 266 px with the same data.
