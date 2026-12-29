# dsh-orchestrator feature fork (upstream v2.1.3)

Includes the upstream 2.1.3 tool parameter fix: localized tool definitions keep the host-compiled JSON Schema, including required fields and object shapes.

This repository is a personal feature fork of [`SShiRkiT/dsh-orchestrator`](https://github.com/SShiRkiT/dsh-orchestrator) `2.1.3` (tag `v2.1.3`, commit `13615a2`). Its package version is `2.1.3-fork.1`, targeting DSH `>=0.4.0-alpha.1 <0.5.0-0`. This release targets DSH 0.4.0-rc.1 and drops 0.3. It retains upstream bilingual UI and prompts, turn-specific worker reports, isolation switching and optional mid-turn configuration updates. Changes to prompts and tool definitions wait until turn end by default. It keeps the package name `@sshirkit/dsh-orchestrator` so it can replace the plugin installed in a personal DSH profile. It is not an official upstream release and is not published to npm.

All v2 core behavior is retained, along with **named routing presets** and **manually enabled, per-session dispatch mode**. In the parent conversation, expand **Subagent completed** to read the closing answer as Markdown or select **Show source** for the original notice. Both context rows and turn triggers are supported. Missing Markdown support falls back to text. Errors, cancellations, missing or omitted answers retain the native presentation. No model input or session log is changed.

`2.0.1-fork.1` also includes the default subagent route precedence fix: a non-empty official DSH default model can no longer be shadowed by stale legacy `workerProvider` / `workerModel` values, including when a legacy preset inherits its scope's current route. An explicitly saved preset `workerRoute` and an explicit session route still win. Saving the official default model in the client now also clears the stale legacy provider/model fields while preserving only the plugin-managed reasoning effort.

## Design adjustment: redesign the UI, not the persistence model

The v2 workbench is already two-column: the left column holds structural navigation, per-row switches and add-row, while the right edits the selected scenario. The old v1 fork inserted another preset panel into that left column. Doing that in v2 would cram the scenario list and blur the distinction between built-in templates and user-named presets. This adaptation therefore:

- **Keeps** the proven v1 data model: each named preset owns a complete scenario table and its **default subagent model route**; a switch writes the library, active id and effective table atomically, and failure restores the last confirmed state.
- **Redesigns** the UI: the summary shows one compact quick-switch selector; the workbench adds a wrapping horizontal toolbar between its header and the existing two columns, without taking either column.
- Makes naming explicit: rename takes a draft, then Enter or **Save name**, never blur autosave; creation opens an inline form and copies/writes only after a name is confirmed with **Create and switch**; deletion still takes two clicks and keeps at least one preset.
- Preset switching changes the scenario routing table together with that preset's own **default subagent** model and reasoning effort. It does not toggle dispatch mode or change retry settings, default failure recovery, or worktree settings.

## 1. Named routing presets

Each preset stores complete v2 entries, including their per-row switch and fallback chain:

```js
{
  id: 'preset-1',
  name: 'Quota fallback',
  // Default subagent route for this preset; null follows the parent model
  workerRoute: { provider: 'provider', model: 'default-worker-model', reasoningEffort: 'medium' },
  entries: [{
    scenario: 'Code review',
    provider: 'provider',
    model: 'backup-model',
    reasoningEffort: 'high',
    agentPreset: 'reviewer',
    enabled: true,
    fallbackRoutes: [{ provider: 'provider', model: 'fallback-model' }],
  }],
}
```

Switching therefore carries disabled rows (`enabled: false`), an explicit empty fallback chain (`fallbackRoutes: []`, meaning none), and a missing field (inherit the global default chain) together with each primary route. They are never flattened into the v1 provider/model table. Limits remain 24 presets and 64 entries per preset; ids are unique per library; names are trimmed and 1–64 characters long.

- The summary and the workbench use the same complete library. Rename, duplicate, delete and switch inside the workbench act on the current settings scope.
- The default scope is global across workspaces. With session-only settings enabled, the session stores an independent complete library and active preset; later global edits do not rewrite that frozen copy. Clearing the settings snapshot restores inheritance from the latest global library but keeps the conversation's dispatch choice.
- Without named presets, the legacy flat `scenarioRoutingEntries` remains the fallback. A missing or unknown active id, or an empty library, also falls back to that flat table. Damaged or duplicate stored presets are skipped individually without losing valid ones; strict Remote inputs reject bad values rather than silently rewriting the library.
- When an old entry omits v2's `enabled`, it is materialized **once** from that scope's legacy `scenarioRoutingEnabled` summary. Later saves and switches preserve explicit booleans. An old disabled configuration cannot be accidentally enabled by row defaults or entirely disabled by the new dispatch default being off.
- The effective summary is computed from the active table's row switches, not copied from the stale flat summary. The prompt sent to the main agent includes only enabled rows in the active table that are allowed to dispatch. Other presets and disabled rows never enter the prompt.
- Each preset also stores an optional `workerRoute` for the **Default subagent** model row at the top. That row shows the active preset's route. With a named preset collection active, editing its default subagent model, reasoning effort, or "follow parent model" choice updates only the active preset and saves with the library. Switching presets switches the default subagent; a new preset copies the current route; other presets and scopes stay unchanged.
- A pre-feature preset without `workerRoute` inherits the owning scope's current default subagent route during normalization; explicit `null` makes that preset follow the parent model. A legacy flat-only scope keeps using upstream's official default-model/legacy-worker write path, and creating its first named preset copies the current default subagent. Once named presets are active, the preset library supplies the default subagent route instead of rewriting DSH's official default-model field on every switch.
- Session-only snapshots freeze the preset library and its default subagent. Clearing the snapshot restores inheritance from the latest global active preset's route. A legacy flat session snapshot with explicit `workerRoute: null` still overrides a non-null global route and follows the parent model.

Related fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `scenarioRoutingPresets` | `[]` | `{ id, name, entries, workerRoute? }[]`; entries have the v2 row fields and `workerRoute` is the preset's default subagent route (`null` follows the parent model) |
| `scenarioRoutingPresets[].workerRoute` | Missing inherits the owning scope's current route | `{ provider, model, reasoningEffort? }` or `null`; normalized presets own independent copies |
| `scenarioRoutingActivePreset` | `""` | Active preset id; empty/unknown selects the flat fallback |
| `scenarioRoutingEntries` | `[]` | Legacy flat list and fallback; named switches also write the effective complete rows here |
| `scenarioRoutingEnabled` | `false` | Upstream compatibility summary; inherited for old rows and recomputed from the effective table on writes |

## 2. Dispatch mode is an explicit per-conversation switch

- New sessions start with dispatch off. `enabled` remains as a deprecated global compatibility field with schema default `false`; production never reads it to decide dispatch. Even an old profile or manual configuration with `enabled: true` cannot enable a session. The global plugin page does not render that switch.
- The conversation's **Dispatch mode** switch calls only the session Remote `setDispatch(sessionId, enabled, expectedRevision)`. It affects just that root; children of the root follow it. Other roots keep their own choices, and new roots start off.
- Dispatch is separate from the settings snapshot. Enabling session-only settings does not opt into dispatch; saving other fields freezes the current dispatch choice in `dispatchEnabled`. Clearing a snapshot removes only syncable settings. If a local dispatch record exists, it writes back a minimal `{ config: {}, dispatchEnabled, revision, updatedAt }`, so the dispatch switch survives.
- Old records without `dispatchEnabled` default off; an old snapshot's copied `enabled: true` is ignored. The old `setConfig({ enabled: boolean })` shorthand maps to a dispatch write. A complete snapshot carrying other fields strips `enabled` and keeps the current dispatch value. Failed or cancelled writes keep the last confirmed value and return an error; the UI reports that attempt beside the switch without polluting the whitelist error area.
- The session Remote adds `orchestratorSession/setDispatch`. `state.enabled` still means session-only settings are active; `state.config.enabled` is the effective dispatch switch.

## Verification and attribution

`test/fork-features.test.mjs` covers strict preset formats, per-preset default subagent route validation/inheritance/switching/follow-parent/session freezing, v2 row/fallback preservation, summaries and prompts, global/session clear, dispatch default off, CAS and Remote descriptors. `test/client.test.mjs` adds the workbench toolbar, top Default subagent edits saved with the active preset and rolled back on failure, new-preset route copying, explicit rename, inline creation, two-click deletion, quick switching, local dispatch error isolation and global snapshot coverage. Existing upstream regressions change only where the requested behavior differs: legacy assembly fixtures explicitly re-enable historic defaults through the test-only `setSessionDispatchResolverForTests`; the new pure-default tests never register it.

Run `node scripts/build-client.mjs --check` and `node --test` from the repository root with Node.js >= 22. Automated client tests exercise the component tree and state flows, not pixel rendering; see the final delivery notes for the extent of live GUI verification.

Upstream authors, copyright and core design remain in `LICENSE`, `package.json` and the original README. This fork does not alter upstream model, delegation, worktree or supervision execution paths.
