// Captures are repository paths. The Gradle wrapper must belong to the selected project.
const forms = [
  /^(?:jest|mocha|rspec|vitest run|npx vitest run|pytest)(?: ([\w./-]+))?$/,
  /^uv run(?: --directory ([\w./-]+))? pytest$/,
  /^go(?: -C ([\w./-]+))? test(?: \.\/\.\.\.)?$/,
  /^cargo test(?: --manifest-path ((?:[\w./-]+\/)?Cargo\.toml))?$/,
  /^mvn(?: -B)?(?: -f ((?:[\w./-]+\/)?pom\.xml))? (?:test|verify)$/,
  /^(?:gradle|(\.\/gradlew)) (?:test|check)$/,
  /^(\.\/([\w./-]+)\/gradlew) -p \2 (?:test|check)$/,
  /^npm --prefix ([\w./-]+) run test$/,
];

export function testRunner(words, validPath) {
  if (!words || words.some((word) => !/^[\w./-]+$/.test(word))) return false;
  const command = words.join(" ");
  for (const form of forms) {
    const match = form.exec(command);
    if (!match) continue;
    const paths = match.slice(1).filter(Boolean);
    if (paths.length) return paths.every(validPath);
    return true;
  }
  return false;
}

// Match commands before the report drops file references and inline code.
const mentions = [
  ...forms,
  /^(?:npm (?:run )?test|node (?:--import \S+ |--[\w-]+ )*--test|vitest)$/,
].map((form) => new RegExp("(?:^|[\\s`(])" + form.source.slice(1, -1) + "(?=$|[\\s`),:;]|\\.(?:$|\\s))", "i"));

export const runnerMention = (text) => mentions.some((form) => form.test(text));
