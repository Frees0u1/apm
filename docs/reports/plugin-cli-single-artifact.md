# Installing the Paseo plugin and the global CLI from one artifact

Issue #813 asks whether the Paseo plugin and the global `apm-flow` CLI can come from the same artifact, so they share one version string and cannot drift in content. Research only: this file is the only change. Nothing was published to any registry. Experiments ran only against the local npm registry metadata (read-only) and `npm pack --dry-run`.

## Conclusions and recommendation

1. **Yes, in principle, through an npm registry: one package, one version, two install commands.** The CLI is `npm i -g <pkg>@next`. The plugin is `paseo plugin install npm:<pkg>`. `paseo plugin update --version <version, tag or range>` exists (checked with `paseo plugin update --help`, Paseo 0.21.4), so a prerelease or the `next` dist-tag can be applied by name. This removes the commit-pin pairing (`plugin.pin`, `paseo plugin update apm --ref <commit>`) because both sides name the same published version.
2. **The package name `apm` is not usable.** `npm view apm` returns an unrelated public package (`apm@1.0.2`, "Actions per minute!"). The package must be scoped, for example `@<owner>/apm`. The candidate scoped name (the maintainer's own scope) returned 404 on `npm view`, so it is free today (not reserved). GitHub Packages requires a scope too.
3. **Open risk that decides the work: the plugin build.** `paseo-plugin.json` runs `npm ci --include=dev --ignore-scripts`. `npm ci` needs a lockfile, and `npm pack` never packs `package-lock.json` (the dry-run file list below has none). The earlier bot comment on the issue showed the same missing-devDependencies failure for the unpacked CI tarball as a directory source. Whether Paseo's `npm:` source runs the build step is **unverified** (see AC-3 table). If it does, the package needs an `npm-shrinkwrap.json`, which npm packs and `npm ci` honours. That is the one change to test first.
4. **Recommendation:** go with the npm `next` dist-tag path, in this order: (a) a throwaway-daemon spike that installs a locally packed, shrinkwrapped scoped tarball through `npm:` (slice 1); (b) only if the spike works, CI publishes each prerelease with `--tag next` and the Release workflow publishes `latest` (slice 2); (c) replace the commit-pin check by a version check (slice 3). The lockfile-in-tarball path is the fallback if Paseo's `npm:` source cannot run the build.

## Evidence

### The npm `next` path, start to end

| Step | Today | With the npm path | Evidence |
|---|---|---|---|
| Package name | `apm`, `"private": true` (`package.json`) | scoped name, `private` removed, `publishConfig.access` set | `npm view apm` returns another project; `npm view @<owner>/apm` with the real scope is a 404 |
| Content | `files` whitelist lists `paseo-plugin.json`, `client/`, `server/`, `shared/`, `bin/`, `workflow/`, `skills/`, `agents/` | unchanged | `npm pack --dry-run --json`: 271 entries, 3.6 MB unpacked, 1.1 MB packed; no `package-lock.json`, no `node_modules` |
| Version string | `scripts/pack-main.mjs --run-number N` stamps `X.Y.Z-ci.N.g<sha>` into the packed copy; the `prerelease` job in `.github/workflows/ci.yml` uploads the tarball to a GitHub prerelease | the same tarball is also published: `npm publish <archive> --tag next` | `scripts/pack-main.mjs`, `ci.yml` `prerelease` job |
| Release | `release.yml` tags `v<version>` and publishes a GitHub Release | adds `npm publish` as `latest` | `release.yml` |
| CLI install | `npm install -g <downloaded .tgz>` (`.github/apm/post-merge.md` section 2) | `npm i -g @scope/apm@next` (or an exact version) | npm behaviour |
| Plugin install | `paseo plugin install git:<owner>/apm --ref <tag>`; Paseo clones and runs the build | `paseo plugin install npm:@scope/apm` | `paseo plugin install --help`: source may be "a registry, directory, Git repository, or npm package" |
| Plugin update to a build | `paseo plugin update apm --ref <commit>` | `paseo plugin update apm --version <version or tag>` | `paseo plugin update --help`: "`--version <version>` Apply an npm version, tag, or range without asking" |

Note on the version string: a prerelease such as `0.7.1-ci.1352.gad12733` sorts below `0.7.1` under semver, so `next` must be a dist-tag moved by each publish, and `latest` must stay with Release only. `npm publish --tag next` never moves `latest`.

### Paseo `npm:` source questions (issue "To explore")

| Question | Answer | Evidence |
|---|---|---|
| Scoped package | Likely yes (a plain npm package spec), **unverified** for the exact `npm:@scope/name` syntax | `--help` only shows "npm: source"; no spike run |
| Private registry or GitHub Packages, with a token | **Unverified.** It depends on whether Paseo's install uses the user's `.npmrc`. The Paseo package directory was not readable in this session (the permission policy refused the read), so no source or docs were checked | none |
| Prerelease version or dist-tag | **Yes for update**: `paseo plugin update --version` takes "an npm version, tag, or range". For first install, `npm:<pkg>@next` is **unverified** | `paseo plugin update --help` |
| `plugin update --version` exists | **Yes**, Paseo 0.21.4 | `paseo plugin update --help` |
| `paseo-plugin.json` `build` runs on an npm install | **Unverified.** Per the issue comment, a directory source does not run it; no experiment was done for `npm:` | issue comment (directory source); nothing for `npm:` |
| The bundled client/server survive an npm install | The published files hold the TypeScript sources (`client/`, `server/`, `index.*.ts[x]`), not a bundle, so a build or an in-daemon bundle is needed. The build needs devDependencies (`@getpaseo/client`) | `npm pack --dry-run`; the earlier failure `Could not resolve type dependency "@getpaseo/client"` |

The unverified rows are one spike (slice 1): a throwaway daemon with its own home and port, as in `.github/scripts/plugin-git-install.sh`, and a local registry, installing a packed tarball with `npm:`.

### Comparison with the lockfile-in-tarball path

| Point | npm `next` path | Lockfile in CI tarball + directory source |
|---|---|---|
| One version for CLI and plugin | Yes, one registry version | Yes, one tarball, but two manual steps (extract and `npm ci`) and a directory path |
| Needs a registry account | Yes | No |
| Plugin install command | `paseo plugin install npm:@scope/apm` | `paseo plugin install <dir>` after `npm ci --include=dev` in that directory |
| Update | `paseo plugin update apm --version <v>` | download, extract, `npm ci`, reinstall |
| Build step | Unverified for `npm:`; needs `npm-shrinkwrap.json` if it runs | Known: the build is skipped for a directory source, so the caller runs `npm ci` |
| Drift checks | One version compare | Today's `plugin.pin` commit compare keeps working |
| Changes to CI | publish step, token | pack with `package-lock.json`, document the extra steps |

### Cost of the recommended path

- **Account and scope:** an npmjs.org account that owns the scope (or the GitHub org for GitHub Packages). Publish rights belong to that owner; only the maintainer should hold them.
- **Token:** prefer npm trusted publishing (OIDC from GitHub Actions; needs `id-token: write` on the job) over a long-lived `NPM_TOKEN` secret. A secret is the fallback. Neither exists in the repository today.
- **`ci.yml`:** the `prerelease` job gains `id-token: write` and a `npm publish "$archive" --tag next` step after the GitHub prerelease upload; it must skip a version already on the registry (a publish cannot be overwritten).
- **`release.yml`:** gains a `npm publish` (as `latest`) after the plugin install check and the tag.
- **`package.json`:** drop `"private": true`, scope the name, set `publishConfig`, ship `npm-shrinkwrap.json`.
- **`.github/apm/post-merge.md`:** sections 1 and 2 replace `paseo plugin update apm --ref` by `--version`, and the global install by `npm i -g @scope/apm@<version>`.
- **`plugin.pin` and skills drift** (`docs/setup.md` "CLI and Paseo plugin alignment", `workflow/spec/engine.md` item 1b): the doctor and the admission gate compare commits today. With one package both sides report the same version, so the compare becomes a version compare and the `--ref <commit>` hint becomes `--version <version>`.
- **Risks:** a public registry makes each prerelease public and permanent (an unpublish window is short); the repository's private details must stay out of the package (the `files` list already limits it).

## Follow-up slices

| # | Title | Priority | Size |
|---|---|---|---|
| 1 | Spike: install a packed, shrinkwrapped scoped tarball through `paseo plugin install npm:` on a throwaway daemon and local registry; record the build, `@next` and `.npmrc` answers | P3 | S |
| 2 | Publish CI builds to npm under `next` and Releases under `latest` (scope, trusted publishing, `package.json`, `ci.yml`, `release.yml`) | P3 | M |
| 3 | Replace the commit-pin plugin check by a version check and update `docs/setup.md`, `engine.md`, `post-merge.md` | P3 | S |
| 4 | Fallback only if slice 1 fails: ship `package-lock.json` in the CI tarball and document the directory install | P3 | S |

Slice 2 depends on slice 1; slice 3 depends on slice 2.
