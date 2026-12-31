// Park or release an epic (`apm-flow epic park|release <n>`): add or remove the label Epic:Parked on an open epic and
// nothing else. The label is the only record (parked.mjs). The CLI and the board use this one operation, so both make the
// same checks. It never creates a label and never touches another label of the issue.
import { ignore } from "../../shared/ignore.mjs";
import { firstLine, sameName } from "../../shared/helpers.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { hasAgentMarkers, resolveGhLogin } from "./identity.mjs";
import { PARKED_LABEL } from "./parked.mjs";
import { isMaintainer } from "./protocol.mjs";
import { SNAPSHOT_VERSION } from "./engine/snapshot.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { repoSlug } from "./state.mjs";

const msg = (e) => firstLine(e);

// Who may park: a human terminal whose gh login is a configured maintainer. An agent session is refused outright, and
// so is an unreadable config or a signed-out gh (the same rule as `say`: workflow/lib/engine/relay.mjs).
function authorize({ config, env, loginOf }) {
  if (hasAgentMarkers(env)) return "epic is for the maintainer; this agent session is not one";
  if (!Array.isArray(config?.maintainers) || !config.maintainers.length) return "the configuration lists no maintainers (is it readable?)";
  const login = loginOf();
  if (!login) return "no gh login to check: sign in with gh as a maintainer";
  if (!isMaintainer(login, config.maintainers)) return `gh is signed in as ${login}, who is not a configured maintainer`;
  return null;
}

// Puts the new label list of one issue into the cached engine snapshot, under the snapshot lock, when that snapshot is for
// this repository and holds the issue. The next tick then reads the new value without a fetch.
function patchSnapshot(dir, repo, issue, labels) {
  stateOf(dir).snapshot.update((snap) => {
    if (!snap || snap.v !== SNAPSHOT_VERSION || (repo && snap.repo !== repo) || !Array.isArray(snap.issues)) return undefined;
    const at = snap.issues.findIndex((i) => i.number === issue);
    if (at < 0) return undefined;
    const issues = snap.issues.slice();
    issues[at] = { ...issues[at], labels: labels.map((name) => ({ name })) };
    return { ...snap, issues };
  });
}

// gh follows GH_REPO over the checkout, but the maintainer check and the snapshot belong to the checkout's repository.
function checkRepo(env, repo) {
  const override = String(env.GH_REPO ?? "").trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
  if (override && !sameName(override, repo)) throw new Error(`GH_REPO names ${override}, but this checkout is ${repo}; unset GH_REPO`);
}

// The labels of an open issue that has the label Epic; throws an Error that names why it is not one.
function epicLabels(gh, issue) {
  let view;
  try {
    view = gh.json("issue", "view", String(issue), "--json", "number,state,labels");
  } catch (e) {
    throw new Error(`#${issue} could not be read: ${msg(e)}`);
  }
  if (!view) throw new Error(`#${issue} does not exist`);
  if (view.state !== "OPEN") throw new Error(`#${issue} is ${String(view.state).toLowerCase()}`);
  const have = labelNames(view);
  if (!have.includes("Epic")) throw new Error(`#${issue} is not an epic (no Epic label)`);
  return have;
}

// { gh, config, issue, parked, env, loginOf, dir } -> { issue, parked, changed }; throws an Error that names the cause.
// `gh` is the object that makeGh(root) returns ({ gh, json, … }), not a function.
// loginOf() reads the gh login (only called outside an agent session). `dir` is the engine state directory.
export function setEpicParked({ gh, config, issue, parked, env = process.env, loginOf = () => resolveGhLogin({ cwd: config?.root, env }), dir = null }) {
  const refused = authorize({ config, env, loginOf });
  if (refused) throw new Error(refused);
  if (!Number.isInteger(issue) || issue <= 0) throw new Error("the target is an issue number (a positive integer)");
  const repo = repoSlug(config.root);
  checkRepo(env, repo);
  const have = epicLabels(gh, issue);
  const was = have.includes(PARKED_LABEL);
  if (was === parked) return { issue, parked, changed: false };
  try {
    gh.gh("issue", "edit", String(issue), parked ? "--add-label" : "--remove-label", PARKED_LABEL);
  } catch (e) {
    throw new Error(`could not ${parked ? "add" : "remove"} ${PARKED_LABEL} on #${issue}: ${msg(e)}${/not found|does not exist|could not add label/i.test(msg(e)) ? `; the repository may have no ${PARKED_LABEL} label (run apm-flow labels sync)` : ""}`);
  }
  if (dir) {
    try {
      patchSnapshot(dir, repo, issue, parked ? [...have, PARKED_LABEL] : have.filter((l) => l !== PARKED_LABEL));
    } catch (e) {
      ignore("the label is written on GitHub; a busy or unreadable snapshot is refetched at the next refresh", e);
    }
  }
  return { issue, parked, changed: true };
}
