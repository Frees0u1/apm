// The board preference contract and its cache: old language clients, independent saves, reset, and late reads.
import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { preferencesGet, preferencesSet } from "../shared/contracts.ts";
import { applyPreferenceWrite, PREFERENCES_KEY, type Preferences } from "../client/preferences-cache.ts";
import { REFRESH_MS } from "../client/refresh.ts";

const HOST = "Europe/Berlin";
const stored = (timeZone: string): Preferences => ({ language: "en", timeZone, hostTimeZone: HOST, timeZoneSource: "settings" });
const hostDefault: Preferences = { language: "en", timeZone: HOST, hostTimeZone: HOST, timeZoneSource: "host-zone" };
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

test("the get output keeps the three zone fields optional, so an older server still parses", () => {
  assert.deepEqual(preferencesGet.output.parse({ language: "de" }), { language: "de" });
  assert.deepEqual(preferencesGet.output.parse({ language: null, needsMigration: true }), { language: null, needsMigration: true });
  assert.deepEqual(preferencesGet.output.parse(hostDefault), hostDefault);
  assert.throws(() => preferencesGet.output.parse({ language: null, timeZoneSource: "elsewhere" }));
});

test("the set input takes a language alone (old client), a zone alone, or a reset, and refuses an empty call", () => {
  assert.deepEqual(preferencesSet.input.parse({ language: "fr" }), { language: "fr" });
  assert.deepEqual(preferencesSet.input.parse({ timeZone: "UTC" }), { timeZone: "UTC" });
  assert.deepEqual(preferencesSet.input.parse({ timeZone: null }), { timeZone: null });
  assert.throws(() => preferencesSet.input.parse({}));
});

test("a language save keeps the zone, and a zone save keeps the language, in either order", async () => {
  const qc = client();
  qc.setQueryData(PREFERENCES_KEY, stored("Asia/Tokyo"));
  await applyPreferenceWrite(qc, { language: "de" });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), { ...stored("Asia/Tokyo"), language: "de" });
  await applyPreferenceWrite(qc, { timeZone: "UTC" });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), { ...stored("UTC"), language: "de" });
  await applyPreferenceWrite(qc, { language: "fr" });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), { ...stored("UTC"), language: "fr" });
});

test("a language save clears needsMigration, while a time zone save keeps it", async () => {
  const qc = client();
  qc.setQueryData(PREFERENCES_KEY, { language: null, needsMigration: true, timeZone: HOST, hostTimeZone: HOST, timeZoneSource: "host-zone" });
  await applyPreferenceWrite(qc, { timeZone: "UTC" });
  assert.equal(qc.getQueryData<Preferences>(PREFERENCES_KEY)?.needsMigration, true);
  await applyPreferenceWrite(qc, { language: "de" });
  assert.equal(qc.getQueryData<Preferences>(PREFERENCES_KEY)?.language, "de");
  assert.equal("needsMigration" in (qc.getQueryData<Preferences>(PREFERENCES_KEY) ?? {}), false);
});

test("a reset shows the host zone at once, with the host source", async () => {
  const qc = client();
  qc.setQueryData(PREFERENCES_KEY, stored("Asia/Tokyo"));
  await applyPreferenceWrite(qc, { timeZone: null });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), hostDefault);
});

test("a write fills an empty cache and keeps an older server's entry free of zone fields", async () => {
  const qc = client();
  await applyPreferenceWrite(qc, { language: "ja" });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), { language: "ja" });
  await applyPreferenceWrite(qc, { timeZone: null });
  assert.deepEqual(qc.getQueryData(PREFERENCES_KEY), { language: "ja", timeZoneSource: "host-zone" });
});

test("a read that started before a save cannot put the old value back", async () => {
  const qc = client();
  qc.setQueryData(PREFERENCES_KEY, stored("Asia/Tokyo"));
  let release: (v: Preferences) => void = () => {};
  const late = new Promise<Preferences>((resolve) => { release = resolve; });
  const read = qc.fetchQuery({ queryKey: PREFERENCES_KEY, queryFn: () => late, staleTime: 0 }).catch(() => "cancelled");
  await applyPreferenceWrite(qc, { timeZone: "UTC" });
  release(stored("Asia/Tokyo"));
  await read;
  assert.equal(qc.getQueryData<Preferences>(PREFERENCES_KEY)?.timeZone, "UTC");
});

test("a save during a poll that carries a CLI language change still shows that change after the save", async () => {
  const qc = client();
  let server: Preferences = stored("Asia/Tokyo");
  let calls = 0;
  let release: (v: Preferences) => void = () => {};
  const queryFn = () => {
    calls += 1;
    if (calls === 2) return new Promise<Preferences>((resolve) => { release = resolve; });
    return Promise.resolve(server);
  };
  const observer = new QueryObserver(qc, { queryKey: PREFERENCES_KEY, queryFn, staleTime: 0, retry: false });
  const unsubscribe = observer.subscribe(() => {});
  await observer.refetch();
  server = { ...stored("Asia/Tokyo"), language: "fr" };
  const poll = observer.refetch().catch(() => "cancelled");
  await applyPreferenceWrite(qc, { timeZone: "UTC" });
  release(server);
  await poll;
  assert.equal(qc.getQueryData<Preferences>(PREFERENCES_KEY)?.language, "fr");
  unsubscribe();
});

test("a CLI set and unset reach the cache on the next refetch, and the poll interval is the 60-second one", async () => {
  assert.equal(REFRESH_MS, 60_000);
  const qc = client();
  let server: Preferences = hostDefault;
  const read = () => qc.fetchQuery({ queryKey: PREFERENCES_KEY, queryFn: async () => server, staleTime: 0 });
  assert.equal((await read()).timeZoneSource, "host-zone");
  server = stored("Asia/Tokyo");
  assert.equal((await read()).timeZone, "Asia/Tokyo");
  server = hostDefault;
  assert.deepEqual(await read(), hostDefault);
});
