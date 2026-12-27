import assert from "node:assert/strict";
import test from "node:test";
import { gateLocked, KEPT_LOCKED_SURFACES, surfaceLocked, type KeptState } from "../client/kept-locks.ts";

const live: KeptState = { forYou: { stale: false, inboxStale: false }, runtime: { stale: false }, status: { stale: false }, runs: { stale: false }, prsKept: false };

// One entry per write the board locks on kept data: the feed that holds the kept value, and the surface's buttons.
const KEPT: Record<(typeof KEPT_LOCKED_SURFACES)[number], KeptState> = {
  followUpSeen: { ...live, forYou: { stale: true } },
  followUpList: { ...live, forYou: { inboxStale: true } },
  runtime: { ...live, runtime: { stale: true } },
  enginePanel: { ...live, runs: { stale: true } },
  engineBanners: { ...live, status: { stale: true } },
  prManual: { ...live, prsKept: true },
};

test("every surface is locked on kept data and unlocked after a live event (#2253 AC-1)", () => {
  for (const surface of KEPT_LOCKED_SURFACES) {
    assert.equal(surfaceLocked(surface, KEPT[surface]), true, `${surface} locks on kept data`);
    assert.equal(surfaceLocked(surface, live), false, `${surface} unlocks on live data`);
  }
});

test("a surface reads only its own feeds (#2253 AC-1)", () => {
  assert.equal(surfaceLocked("runtime", KEPT.engineBanners), false, "kept status does not lock Runtime");
  assert.equal(surfaceLocked("engineBanners", KEPT.enginePanel), false, "kept runs do not lock the banners");
  assert.equal(surfaceLocked("enginePanel", KEPT.engineBanners), true, "the Engine panel follows the status feed too");
  assert.equal(surfaceLocked("followUpList", KEPT.runtime), false);
  assert.equal(surfaceLocked("followUpList", {}), false, "a source with no flags is live");
});

test("gateLocked is true when any gate shows kept data and false for none", () => {
  assert.equal(gateLocked(), false);
  assert.equal(gateLocked(undefined, null, { stale: false }), false);
  assert.equal(gateLocked({ stale: false }, { stale: true }), true);
});
