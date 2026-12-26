// About: the effective settings with their sources, and the diagnostics text that is safe to paste in public.
import assert from "node:assert/strict";
import test from "node:test";
import { aboutViewSchema, GH_SIGNED_OUT, settingsSchema, type Settings } from "../shared/contracts.ts";
import { privateContent } from "../server/github-privacy.mjs";
import { buildAbout, diagnosticsText, redact, type AboutDeps } from "../server/about.ts";
import { refreshAbout, takeFresh } from "../client/refresh.ts";

const HOME = { home: "/Users/alice", hostname: "alices-mac" };
const SECRET = "s3cr3t-signing-value-91f2";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const status = { listening: true, address: "0.0.0.0:9000/apm/webhook", error: null, lastDelivery: 5, lastRejected: null, repos: [], recent: [] };

const seeded = (over: Partial<Settings> = {}): Settings => settingsSchema.parse({
  repos: ["acme/app"], ghUser: "alice", ghPath: "/opt/homebrew/bin/gh",
  webhook: { enabled: true, host: "0.0.0.0", port: 9000, secret: SECRET, publicUrl: "https://hooks.alices-mac.internal/apm/webhook" },
  ...over,
});
const deps = (over: Partial<AboutDeps> = {}): AboutDeps => ({
  settings: async () => seeded(),
  login: async () => "alice",
  webhook: () => status,
  web: () => ({ listening: false, address: null, error: null }),
  checkouts: async () => [{ repo: "acme/app", path: "/Users/alice/src/app", source: "settings" }],
  workflows: async () => [{ repo: "acme/app", source: "file", file: ".github/apm.example.yml", url: "", error: null, workflow: undefined as never }],
  version: () => "1.2.3",
  ...over,
});

test("diagnostics text holds none of the secret, a token, a private host, a home path or a custom listener address", async () => {
  const view = await buildAbout(deps({
    login: async () => { throw new Error(`gh failed at /Users/alice/bin/gh with ${TOKEN} on alices-mac`); },
    workflows: async () => [{ repo: "acme/app", source: "file", file: ".github/apm.example.yml", url: "", error: `bad key in /Users/alice/src/app: ${TOKEN}`, workflow: undefined as never }],
  }), HOME);
  for (const text of [view.text, JSON.stringify(view.github.rows.map((r) => r.problem)), JSON.stringify(view.repository.rows.map((r) => r.problem))]) {
    for (const leak of [SECRET, TOKEN, "hooks.alices-mac.internal", "/Users/alice", "alices-mac", "0.0.0.0", "9000", "/opt/homebrew"]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  }
  assert.deepEqual(privateContent(view.text, HOME), []);
  assert.match(view.text, /Listener address: custom \(user\)/);
  assert.match(view.text, /Secret: set \(user\)/);
  assert.match(view.text, /gh command: custom \(user\)/);
  assert.match(view.text, /acme\/app checkout: found \(settings\) \(user\)/);
});

test("redact: a value the patterns miss is dropped with its whole line when privateContent still finds it", () => {
  const out = redact("ok line\nsee ~/.ssh/id_rsa now\nBearer abcdefghijklmnopqrstuvwxyz", HOME);
  assert.deepEqual(privateContent(out, HOME), []);
  assert.ok(out.startsWith("ok line"));
  // diagnosticsText runs the same pass over rows that carry private text in `copy`.
  const text = diagnosticsText({
    github: { ok: true, error: null, rows: [{ label: "x", value: "", copy: "from /Users/alice/x", source: null, problem: null, repair: null }] },
    live: { ok: false, error: `down at 127.0.0.1:8787 ${TOKEN}`, rows: [] }, repository: { ok: true, error: null, rows: [] }, apm: { ok: true, error: null, rows: [] },
  }, HOME);
  assert.deepEqual(privateContent(text, HOME), []);
});

test("redact: a generic temp path stays; a temp path with the user name or user id, and the per-user temp folder, are redacted (#2100)", () => {
  const opts = { ...HOME, user: "alice", uid: 501 };
  const generic = "run echo -o /tmp/x | xargs sort";
  assert.equal(redact(generic, opts), generic);
  for (const text of ["see /tmp/alice/log now", "see /tmp/tool-501/log now", "see /var/folders/ab/T/log now"]) {
    const out = redact(text, opts);
    assert.equal(out, "see <redacted> now", text);
    assert.deepEqual(privateContent(out, opts), []);
  }
  assert.equal(redact('see "/tmp/build logs/tool-501/f" now', opts), "see \"<redacted>\" now");
  // A configured checkout below the temp root does not hide the user id that follows it.
  const checkout = redact("failed at /tmp/work/tool-501/log", { ...opts, scrub: ["/tmp/work/"] });
  assert.ok(!checkout.includes("501"), checkout);
  assert.deepEqual(privateContent(checkout, opts), []);
});

test("a short secret does not redact the allowlisted text, and a home path with a space is removed whole", async () => {
  const short = seeded({ webhook: { ...seeded().webhook, secret: "user" } });
  const view = await buildAbout(deps({ settings: async () => short }), HOME);
  assert.ok(!view.text.includes("<redacted>"), view.text);
  assert.match(view.text, /Live updates: on \(user\)/);
  const spaced = { home: "/Users/Ann Lee", hostname: "alices-mac" };
  const out = await buildAbout(deps({ settings: async () => { throw new Error("EACCES: /Users/Ann Lee/.config/apm/settings.json"); } }), spaced);
  assert.ok(!out.text.includes("Lee") && !out.github.error!.includes("Lee") && !out.live.error!.includes("settings.json"), out.text);
  assert.deepEqual(privateContent(out.text, spaced), []);
});

test("the view carries only whether a secret is set, never the secret", async () => {
  const view = await buildAbout(deps(), HOME);
  assert.equal(view.secretSet, true);
  assert.ok(!JSON.stringify(view).includes(SECRET));
  assert.deepEqual(Object.keys(aboutViewSchema.shape).sort(), ["apm", "github", "live", "repository", "secretSet", "text"]);
  assert.equal(aboutViewSchema.safeParse(view).success, true);
  const none = await buildAbout(deps({ settings: async () => seeded({ webhook: settingsSchema.parse({}).webhook }) }), HOME);
  assert.equal(none.secretSet, false);
});

test("one failed read gives that group an error and leaves the others", async () => {
  const failing: Record<string, Partial<AboutDeps>> = {
    live: { webhook: () => { throw new Error("listener state unavailable"); } },
    repository: { checkouts: async () => { throw new Error("paseo is not reachable"); } },
    apm: { version: () => { throw new Error("no package.json"); } },
  };
  for (const [group, over] of Object.entries(failing)) {
    const view = await buildAbout(deps(over), HOME);
    for (const key of ["github", "live", "repository", "apm"] as const) {
      if (key === group) {
        assert.equal(view[key].ok, false, key);
        assert.ok(view[key].error, key);
        assert.deepEqual(view[key].rows, []);
      } else {
        assert.equal(view[key].ok, true, `${key} when ${group} fails`);
        assert.ok(view[key].rows.length > 0, `${key} when ${group} fails`);
      }
    }
    assert.match(view.text, /Could not read: /);
  }
  // A settings failure reaches the three groups that need it, not the version.
  const view = await buildAbout(deps({ settings: async () => { throw new Error("store unavailable"); } }), HOME);
  assert.deepEqual([view.github.ok, view.live.ok, view.repository.ok, view.apm.ok], [false, false, false, true]);
  assert.equal(view.apm.rows[0]?.label, "Board plugin and apm-flow");
  assert.equal(view.secretSet, false);
});

test("About Web board row reports off, listening, refusal, bind error, build error while listening, and redacts custom addresses", async () => {
  const webRow = (v: Awaited<ReturnType<typeof buildAbout>>) => v.apm.rows.find((r) => r.label === "Web board")!;

  // Off (default)
  const off = await buildAbout(deps(), HOME);
  assert.deepEqual(webRow(off), { label: "Web board", value: "Off", copy: "off", source: "default", problem: null, repair: null });

  // Listening on default address
  const def = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "127.0.0.1", port: 8790, allowPublic: false } }),
    web: () => ({ listening: true, address: "127.0.0.1:8790", error: null }),
  }), HOME);
  assert.deepEqual(webRow(def), { label: "Web board", value: "Listening on 127.0.0.1:8790", copy: "listening (default)", source: "user", problem: null, repair: null });

  // Listening on custom Tailscale address
  const custom = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "100.64.12.34", port: 9090, allowPublic: false } }),
    web: () => ({ listening: true, address: "100.64.12.34:9090", error: null }),
  }), HOME);
  assert.equal(webRow(custom).value, "Listening on 100.64.12.34:9090");
  assert.equal(webRow(custom).copy, "listening (custom)");
  assert.equal(webRow(custom).problem, null);
  assert.equal(webRow(custom).repair, null);
  assert.match(custom.text, /Web board: listening \(custom\) \(user\)/);
  assert.ok(!custom.text.includes("100.64.12.34") && !custom.text.includes("9090"), custom.text);
  assert.deepEqual(privateContent(custom.text, HOME), []);

  // Build error while listening
  const buildErr = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "100.64.12.34", port: 9090, allowPublic: false } }),
    web: () => ({ listening: true, address: "100.64.12.34:9090", error: "Build failed in /Users/alice/apm: missing esbuild" }),
  }), HOME);
  assert.equal(webRow(buildErr).value, "Listening on 100.64.12.34:9090");
  assert.equal(webRow(buildErr).repair, "web");
  assert.ok(webRow(buildErr).problem && !webRow(buildErr).problem!.includes("/Users/alice"));
  assert.ok(!buildErr.text.includes("100.64.12.34") && !buildErr.text.includes("/Users/alice"), buildErr.text);
  assert.deepEqual(privateContent(buildErr.text, HOME), []);

  // Refusal with private host
  const refused = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "box.tailnet.internal", port: 9090, allowPublic: false } }),
    web: () => ({ listening: false, address: null, error: "Refused to listen on box.tailnet.internal: it is not a private address" }),
  }), HOME);
  assert.equal(webRow(refused).value, "Not listening");
  assert.equal(webRow(refused).copy, "not listening (custom)");
  assert.equal(webRow(refused).repair, "web");
  for (const text of [refused.text, webRow(refused).problem ?? ""]) {
    assert.ok(!text.includes("box.tailnet.internal") && !text.includes("9090"), text);
  }
  assert.deepEqual(privateContent(refused.text, HOME), []);

  // Refusal and bind error with short non-private IP (< 8 chars)
  const shortIp = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "8.8.8.8", port: 9090, allowPublic: false } }),
    web: () => ({ listening: false, address: null, error: "Refused to listen on 8.8.8.8: it is not a private address" }),
  }), HOME);
  for (const text of [shortIp.text, webRow(shortIp).problem ?? ""]) {
    assert.ok(!text.includes("8.8.8.8") && !text.includes("9090"), text);
  }
  assert.deepEqual(privateContent(shortIp.text, HOME), []);
  const shortIpBind = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "8.8.8.8", port: 9090, allowPublic: true } }),
    web: () => ({ listening: false, address: null, error: "Cannot listen on 8.8.8.8:9090: EADDRINUSE" }),
  }), HOME);
  for (const text of [shortIpBind.text, webRow(shortIpBind).problem ?? ""]) {
    assert.ok(!text.includes("8.8.8.8") && !text.includes("9090"), text);
  }
  assert.deepEqual(privateContent(shortIpBind.text, HOME), []);

  // Bind error with custom address and port
  const bindErr = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "100.64.12.34", port: 9090, allowPublic: false } }),
    web: () => ({ listening: false, address: null, error: "Cannot listen on 100.64.12.34:9090: EADDRINUSE" }),
  }), HOME);
  assert.equal(webRow(bindErr).value, "Not listening");
  assert.equal(webRow(bindErr).repair, "web");
  for (const text of [bindErr.text, webRow(bindErr).problem ?? ""]) {
    assert.ok(!text.includes("100.64.12.34") && !text.includes("9090"), text);
  }
  assert.deepEqual(privateContent(bindErr.text, HOME), []);

  // Stopped listener when enabled without explicit error
  const stopped = await buildAbout(deps({
    settings: async () => seeded({ web: { enabled: true, host: "127.0.0.1", port: 8790, allowPublic: false } }),
    web: () => ({ listening: false, address: null, error: null }),
  }), HOME);
  assert.equal(webRow(stopped).value, "Not listening");
  assert.equal(webRow(stopped).problem, "The web board listener is not running");
  assert.equal(webRow(stopped).repair, "web");
});

test("the same stored settings give the same view from fresh deps, as after a restart", async () => {
  const stored = JSON.stringify(seeded());
  const make = () => deps({ settings: async () => settingsSchema.parse(JSON.parse(stored)) });
  assert.deepEqual(await buildAbout(make(), HOME), await buildAbout(make(), HOME));
});

test("upgrade: a stored custom listener and proxy path give the same Listener address row after a fresh load", async () => {
  const stored = JSON.stringify(seeded({ webhook: { ...seeded().webhook, host: "192.0.2.10", port: 9100, path: "/hooks/apm", publicUrl: "https://proxy.example.com/apm/webhook" } }));
  const load = () => buildAbout(deps({ settings: async () => settingsSchema.parse(JSON.parse(stored)) }), HOME);
  const before = await load();
  const after = await load();
  const row = (v: typeof before) => v.live.rows.find((r) => r.label === "Listener address")!;
  assert.equal(row(before).source, "user");
  assert.deepEqual(row(after), row(before));
  assert.deepEqual(after.live, before.live);
});

test("each row names its source, and a problem row has one repair", async () => {
  const defaults = settingsSchema.parse({});
  const view = await buildAbout(deps({
    settings: async () => ({ ...defaults, repos: ["acme/app"] }),
    login: async () => { throw new Error(GH_SIGNED_OUT); },
    webhook: () => status,
    checkouts: async () => [{ repo: "acme/app", path: null, source: null }],
  }), HOME);
  const by = (g: keyof typeof view & ("github" | "live" | "repository" | "apm"), label: string) => view[g].rows.find((r) => r.label === label)!;
  assert.equal(by("github", "gh command").source, "default");
  assert.equal(by("github", "Account").repair, "github");
  assert.equal(by("github", "Account").problem, GH_SIGNED_OUT);
  assert.equal(by("live", "Listener address").source, "default");
  assert.equal(by("live", "Live updates").source, "default");
  assert.equal(by("repository", "acme/app checkout").repair, "stats");
  assert.equal(by("repository", "acme/app workflow file").source, "detected");
  assert.equal(by("apm", "Board plugin and apm-flow").source, "detected");

  const detected = await buildAbout(deps({ settings: async () => seeded({ ghUser: "" }), checkouts: async () => [{ repo: "acme/app", path: "/x", source: "workspace" }] }), HOME);
  assert.equal(detected.github.rows[0]!.source, "detected");
  assert.equal(detected.repository.rows[0]!.source, "detected");
  assert.equal(detected.github.rows[0]!.repair, null);

  const repair = await buildAbout(deps({ webhook: () => ({ ...status, listening: false, error: `EADDRINUSE 0.0.0.0:9000` }) }), HOME);
  const delivery = repair.live.rows.find((r) => r.label === "Delivery")!;
  assert.equal(delivery.repair, "live");
  assert.ok(delivery.problem && !delivery.problem.includes("9000"));
});

test("About › Refresh reads the workflow files first and asks GitHub once, for the next fetch of each only (AC-5)", async () => {
  const keys: string[] = [];
  const taken: unknown[] = [];
  // A mounted query takes its flag when it fetches; the fake does the same for the workflow files and the forms.
  const qc = { invalidateQueries: (f: { queryKey: readonly unknown[]; exact?: boolean }) => {
    const key = `${f.queryKey.join("/")}${f.exact ? " exact" : ""}`;
    keys.push(key);
    if (key === "apm/workflows exact") taken.push(takeFresh("workflows"));
    if (key === "apm/workflows/formats") taken.push(takeFresh("formats"));
    return Promise.resolve();
  } };
  assert.equal(takeFresh("workflows"), undefined);
  await refreshAbout(qc);
  // The workflow files go first and alone; the diagnostics, the forms and the config follow.
  assert.equal(keys[0], "apm/workflows exact");
  assert.deepEqual(keys.slice(1).sort(), ["apm/about", "apm/config", "apm/workflows/formats"]);
  // The flag is taken by the one fetch.
  assert.deepEqual(taken, [true, true]);
});

test("About › Refresh with About closed leaves no flag behind, so a later normal open reads the cache (AC-5)", async () => {
  // No query is mounted: nothing takes a flag during the refresh.
  await refreshAbout({ invalidateQueries: () => Promise.resolve() });
  assert.equal(takeFresh("workflows"), undefined);
  assert.equal(takeFresh("formats"), undefined);
  // A failed invalidation clears them too.
  await assert.rejects(refreshAbout({ invalidateQueries: () => Promise.reject(new Error("gone")) }), /gone/);
  assert.equal(takeFresh("workflows"), undefined);
});
