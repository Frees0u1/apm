# Settings layout proposal

[Prototype](settings-layout/index.html) · [Control names](../board-feature-map.md) · [Source files](../../workflow/spec/config.md)

The examples use fictitious data. The prototype previews edits in memory. It uses no server or RPC. The live work is tracked in [#2826](https://github.com/Frees0u1/apm/issues/2826), [#2827](https://github.com/Frees0u1/apm/issues/2827) and [#2828](https://github.com/Frees0u1/apm/issues/2828).

## Entry points

| From | Open |
|---|---|
| Toolbar › Settings | This machine › Board preferences |
| Machine page › Providers › Active profile | Keep the sheet for `profiles.default`. Add a separate link to This machine › Run settings (#profile). It focuses the selected repository's profile. |
| Runs › Change capacity | This machine › Run settings (#runs) |
| Settings › Permissions | Rules for the selected repository (#permissions). Ask which saved repository to use when there are several. |
| About › Repository values | Repository › Repository values (#repository) |
| Settings › Open About | About keeps diagnostics, Refresh, Copy diagnostics, Repair, Open workflow and Back. |

Keep the repository selector above the groups. Repositories, Search, Add and Done manage the saved list under This machine. A switch asks about pending edits before it reloads the new repository. Back returns to the opener. Keep the existing RPCs for older boards.

## Control map

| Group | Controls and ownership |
|---|---|
| Kit | Schema defaults and built-in rules outside the repository home. Show the effective default, source and key. Explain shows the layers. No write action. |
| Repository | Group by repository home, including kit defaults and unset keys. Keep machine rows in This machine. Show `repoFile` for defaults and unset keys, with the row file as a fallback. Show `verification` and `coreContracts` values from the recorded default-branch commit. Without a base, show the current value and a note that the gates use no value. Show maintainers, labels, issue types, commands, checks, verification, review domains and critical paths, shared permissions and other repository keys. Show the actual file, including the old example file when in use. Change by PR. |
| This machine · Paseo | Rich sidebar, Notifications switch (`webhook.notify`) and link to notification events. Web board enable, listen address, port, public address and Copy URL. Request settings include Automatic, drafting agent and model, agent choice, provider default and model choice. |
| This machine · settings.yml | Event channels (`notifications.events.*.channel`) and supervisor settings (`supervisor.*`). Use the active profile for legacy layouts. Keep the notification log, entry and Machine links in the events view. |
| This machine · Paseo | GitHub account choice, typed account, active account, path to gh, Advanced, Check path and Check again. Live updates include setup, repair, manage, payload URL, Add path, secret status, generate, replace, keep, copy, Copy command, port, listen address, path, Advanced, Back, Discard and Save. Show only Set or Not set for secrets. |
| This machine · settings.yml | Language choice saves at once. Report time zone and reset use the host default when unset. Providers and policy, quota, engine and notify, and machine permission settings use their declared key homes. Include repository-specific settings under repos. Eva shows the grant state and Edit by hand. |
| This machine · profiles | Roles and models (`dispatch.roles.*`), capacity, review providers and limits. Profile choice, Compare, Compare with, New profile, name, empty, template, create, suggest as template, cancel, switch and let dropped providers finish. Show the selection source separately from the profile file. |
| This machine · runtime | Overrides strip, step value, override for a while, new value, duration, custom duration, reason, apply, cancel and remove override. Show the end time and the value that returns. |

Each row of Run settings, Sources, Repository and Kit shows a plain label in the board language. The label comes from `settingLabel` in `client/setting-labels.ts`, so a key has the same words in all three groups. The config key shows below the label as a muted monospace line. You can select and copy it. A key with no label shows the raw key as its label. The accessible names of the controls keep the key. Run settings hide the source badge for a value from the kit default. The badge shows for each other source: repository, `settings.yml`, profile, override, grant and host time zone.

For each key use the winning layer for the source and the declared home for the target. An override can hide the saved profile value. Keep the value sheet, menu, Change in settings.yml or profile, reset and Explain together. Keep the board Save and Discard separate from Review and save for run settings. Show old and new values, targets, errors and Retry. Keep Cancel, Save, Close, Keep editing and Discard. Show loading, missing profile and migration warnings at the affected section.

## Permissions

Show rules by role and decision. Keep broker order within each owner. Show Allow, Ask and Deny even when empty. Rule details include scope, pattern, reason, expiry and all-role status.

- Kit holds built-in rules. Show or hide them.
- Repository holds shared rules in `permissions.rules.<role>`. Show Change by PR.
- This machine holds local entries, grants and rules in permissions.yml and legacy profile rules. Keep Revoke and confirmation for grants.
- For temporary `unattended-allow` entries in runtime.json, use Release (`runtimeRelease`) and Extend (`runtimeExtend`). Reserve override controls for config keys.
- Add entry, Edit and Remove apply to local entries. Confirm removal. The sheet keeps decision, role, scope, pattern, expiry, reason, match preview, Cancel and Save. For a shared scope show the PR route. Keep the existing restrictions on each field.

## Control choices

Use switches for the sidebar, notifications, web board and public access. Use a list for language, time zone and profile. Offer the host default in the time zone list. Use a text field for a path or a rule pattern and a number field for a port.

For capacity, use a number field with minus and plus buttons. A slider would impose a maximum. For quota, use a slider with the percentage next to it. The range is 1 to 100.

Show the value in the control. Show the active value separately during edits and overrides. Name the save target only when it differs from the source. For example, an override can keep two implementers active while the profile field shows five.

## Layout and motion

The main view is 1280 × 800. The maintainer can compare the source and save target in one row. At 390 × 844 the path wraps below the value and action. Use system text, muted paths in monospace and the board's blue accent for the active group. Keep the page still on entry. The group underline changes in 130 ms. The button press takes 120 ms. The switch moves in 150 ms. Reduced motion applies each state at once and removes the press scale.
