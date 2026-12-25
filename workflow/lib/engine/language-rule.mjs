// The output-language rule: one canonical sentence block (the skills and agents/apm-verifier.md carry it word for word,
// a test guards that) and a formatter that adds the resolved values for an engine brief. The table behind it is the
// "Output language" section of workflow/spec/report.md.

export const LANGUAGE_RULE = "Output language: write GitHub text and repository text in `submit.language`. This covers titles and bodies of issues and PRs, comments, plans, review findings, verifier reports, the report details above the block, `summary`, `findings`, `apm-plan`, commit messages, code comments and defect filings. Write each decision-card field in `report.language`. The fields are `needs`, `options[].label`, `options[].does`, `options[].pros`, `options[].cons`, `recommendWhy` and the `--why` text of `apm-flow decide recommend`. Write the board UI, supervisor reports, notifications and replies to the user in `report.language`. Pick the writing skill from `docSkills` by the language of the text. The table is the Output language section of workflow/spec/report.md.";

// The rule plus the resolved values of a config ({ submit: { language }, report: { language } }).
export function languageRule(config) {
  const submit = config?.submit?.language ?? "en";
  const report = config?.report?.language ?? "en";
  return `${LANGUAGE_RULE} Resolved for this repository: \`submit.language\` = \`${submit}\`; \`report.language\` = \`${report}\`.`;
}
