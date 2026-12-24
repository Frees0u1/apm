// Every path under the package root that the permission policy compiler reads. `npm run policy-diff -- --ref` extracts these
// from the ref; a test compiles a copy that holds only these, so a path the compiler reads but the list lacks fails there.
// `skills` is read by kitSkills() (workflow/lib/skill-names.mjs) for the Skill(...) rules.
export const POLICY_PATHS = ["bin", "workflow", "shared", "server", "skills", "package.json"];
