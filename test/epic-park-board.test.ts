import assert from "node:assert/strict";
import { test } from "node:test";
import { epicPark, epicSwitchMode } from "../shared/epic-park.ts";
import { setEpicParked, type EpicParkDeps } from "../server/epic-park.ts";

// A fake CLI: `outputs` maps the arguments to the JSON the command prints; the calls and nudges are recorded.
function fakes(over: Partial<EpicParkDeps> = {}) {
  const calls: string[][] = [];
  const nudges: unknown[] = [];
  const outputs: Record<string, unknown> = {};
  const deps: EpicParkDeps = {
    checkRepo: async (repo) => {
      if (repo !== "acme/widgets" && repo !== "acme/empty") throw new Error(`${repo} is not one of the configured repositories.`);
    },
    checkoutOf: async (repo) => (repo === "acme/widgets" ? "/src/widgets" : null),
    cli: async (checkout, args) => {
      calls.push([checkout, ...args]);
      return JSON.stringify(outputs[args.join(" ")]);
    },
    remoteOf: async (checkout) => (checkout === "/src/widgets" ? "Acme/Widgets" : null),
    nudge: (repo, opts) => void nudges.push([repo, opts]),
    ...over,
  };
  return { deps, calls, nudges, outputs };
}

test("setEpicParked runs `epic park|release <n> --json` with no --by, nudges with refreshGithub, and a repeat says changed: false", async () => {
  const f = fakes();
  f.outputs["epic park 40 --json"] = { issue: 40, parked: true, changed: true };
  f.outputs["epic release 40 --json"] = { issue: 40, parked: false, changed: true };
  assert.deepEqual(epicPark.output.parse(await setEpicParked(f.deps, "acme/widgets", 40, true)), { issue: 40, parked: true, changed: true });
  assert.deepEqual(await setEpicParked(f.deps, "acme/widgets", 40, false), { issue: 40, parked: false, changed: true });
  f.outputs["epic park 40 --json"] = { issue: 40, parked: true, changed: false };
  assert.deepEqual(await setEpicParked(f.deps, "acme/widgets", 40, true), { issue: 40, parked: true, changed: false });
  // The command checks the gh login itself and refuses any other argument, so none is added.
  assert.deepEqual(f.calls, [
    ["/src/widgets", "epic", "park", "40", "--json"], ["/src/widgets", "epic", "release", "40", "--json"], ["/src/widgets", "epic", "park", "40", "--json"],
  ]);
  assert.deepEqual(f.nudges, Array(3).fill(["acme/widgets", { refreshGithub: true }]));
});

test("setEpicParked keeps the cause text of the CLI, and a refusal nudges nothing", async () => {
  for (const cause of [
    "epic park: gh is signed in as bob, who is not a configured maintainer",
    "epic park: #41 is not an epic (no Epic label)",
    "epic park: could not add Epic:Parked on #40: HTTP 502; the repository may have no Epic:Parked label (run apm-flow labels sync)",
    "epic park: epic is for the maintainer; this agent session is not one",
  ]) {
    const f = fakes({ cli: async () => { throw new Error(cause); } });
    await assert.rejects(setEpicParked(f.deps, "acme/widgets", 40, true), (e: Error) => e.message === cause);
    assert.deepEqual(f.nudges, []);
  }
});

test("setEpicParked refuses an unconfigured repository and a repository with no checkout before it runs the CLI", async () => {
  const f = fakes();
  await assert.rejects(setEpicParked(f.deps, "evil/repo", 40, true), /not one of the configured repositories/);
  await assert.rejects(setEpicParked(f.deps, "acme/empty", 40, true), /No checkout of acme\/empty/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.nudges, []);
});

test("setEpicParked refuses a checkout whose origin is another repository, or has none, and runs no CLI", async () => {
  for (const remoteOf of [async () => "acme/gadgets", async () => null]) {
    const f = fakes({ remoteOf });
    await assert.rejects(setEpicParked(f.deps, "acme/widgets", 40, true), /Choose the checkout again/);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.nudges, []);
  }
});

test("the RPC input is validated: a positive integer number and a boolean", () => {
  assert.deepEqual(epicPark.input.parse({ repo: "acme/widgets", number: 40, parked: true }), { repo: "acme/widgets", number: 40, parked: true });
  for (const bad of [{ number: 0, parked: true }, { number: 1.5, parked: true }, { number: 40 }, { number: 40, parked: "yes" }]) {
    assert.throws(() => epicPark.input.parse({ repo: "acme/widgets", ...bad }));
  }
});

test("the switch is inert on a read-only preview card and disabled while a write is pending", () => {
  assert.deepEqual([epicSwitchMode(true, false), epicSwitchMode(true, true), epicSwitchMode(false, true), epicSwitchMode(false, false)], ["inert", "inert", "disabled", "enabled"]);
});
