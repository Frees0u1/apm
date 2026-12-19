// The state of a checkout for the hot update. `git archive HEAD` builds the pack and the plugin copy, so only a
// change to a tracked file can differ from what is installed. An untracked file is listed, never a failure.
// `git` takes the arguments of one git command and returns its trimmed output.
export function treeState(git) {
  const lines = (out) => out.split("\n").filter(Boolean);
  return {
    tracked: lines(git("status", "--porcelain", "--untracked-files=no")),
    untracked: lines(git("ls-files", "--others", "--exclude-standard")),
  };
}
