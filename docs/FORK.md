# dsh-orchestrator feature fork (upstream v2.0.0)

This repository is a personal feature fork of [`SShiRkiT/dsh-orchestrator`](https://github.com/SShiRkiT/dsh-orchestrator) `2.0.0` (tag `v2.0.0`, commit `34f9bb6`), adapted on top of upstream main `59da2bd`. Its package version is `2.0.0-fork.2`. It keeps the package name `@sshirkit/dsh-orchestrator` so it can replace the plugin installed in a personal DSH profile. It is not an official upstream release and is not published to npm.

All v2 core behavior is retained: per-row scenario switches, fallback routes, retry/recovery, worktree reuse and release, native session status, and the modular persistence model. The fork maintains only two local additions: **named routing presets** and **manually enabled, per-session dispatch mode**.

## Design adjustment: redesign the UI, not the persistence model

The v2 workbench is already two-column: the left column holds structural navigation, per-row switches and add-row, while the right edits the selected scenario. The old v1 fork inserted another preset panel into that left column. Doing that in v2 would cram the scenario list and blur the distinction between built-in templates and user-named presets. This adaptation therefore:

- **Keeps** the proven v1 data model: each named preset owns a complete scenario table; a switch writes the library, active id and effective table atomically, and failure restores the last confirmed state.
- **Redesigns** the UI: the summary shows one compact quick-switch selector; the workbench adds a wrapping horizontal toolbar between its header and the existing two columns, without taking either column.
- Makes naming explicit: rename takes a draft, then Enter or **Save name**, never blur autosave; creation opens an inline form and copies/writes only after a name is confirmed with **Create and switch**; deletion still takes two clicks and keeps at least one preset.
- Preset switching changes the complete scenario table together with **the preset's saved default fallback model list**. It does not toggle dispatch mode or change worker defaults, retry settings, worktree defaults, fallback enablement, or the fallback trigger mode.

## 1. Named routing presets

Each preset stores complete v2 entries, including their per-row switch and fallback chain:

```js
{
  id: 'preset-1',
  name: 'Quota fallback',
  entries: [{
    scenario: 'Code review',
    provider: 'provider',
    model: 'backup-model',
    reasoningEffort: 'high',
    agentPreset: 'reviewer',
    enabled: true,
    fallbackRoutes: [{ provider: 'provider', model: 'fallback-model' }],
  }],
  // Default fallback chain used by the default source and by scenarios inheriting defaults
  defaultFallbackRoutes: [
    { provider: 'provider', model: 'default-fallback', reasoningEffort: 'low' },
  ],
}
```

Switching therefore carries disabled rows (`enabled: false`), an explicit empty fallback chain (`fallbackRoutes: []`, meaning none), and a missing field (inherit the global default chain) together with each primary route. They are never flattened into the v1 provider/model table. Limits remain 24 presets and 64 entries per preset; ids are unique per library; names are trimmed and 1–64 characters long.

- The summary and the workbench use the same complete library. Rename, duplicate, delete and switch inside the workbench act on the current settings scope.
- The default scope is global across workspaces. With session-only settings enabled, the session stores an independent complete library and active preset; later global edits do not rewrite that frozen copy. Clearing the settings snapshot restores inheritance from the latest global library but keeps the conversation's dispatch choice.
- Without named presets, the legacy flat `scenarioRoutingEntries` remains the fallback. A missing or unknown active id, or an empty library, also falls back to that flat table. Damaged or duplicate stored presets are skipped individually without losing valid ones; strict Remote inputs reject bad values rather than silently rewriting the library.
- When an old entry omits v2's `enabled`, it is materialized **once** from that scope's legacy `scenarioRoutingEnabled` summary. Later saves and switches preserve explicit booleans. An old disabled configuration cannot be accidentally enabled by row defaults or entirely disabled by the new dispatch default being off.
- The effective summary is computed from the active table's row switches, not copied from the stale flat summary. The prompt sent to the main agent includes only enabled rows in the active table that are allowed to dispatch. Other presets and disabled rows never enter the prompt.
- Each preset also owns an ordered `defaultFallbackRoutes` list. The workbench's default-fallback editor shows and edits the active preset's list. Switching, creating, renaming, deleting, or editing that list writes `workerFallbackRoutes`, `scenarioRoutingPresets`, and `scenarioRoutingActivePreset` atomically. Per-scenario custom chains remain independent; a scenario set to inherit defaults uses the active preset's default fallback models. A new preset copies the current default chain; editing one preset leaves other presets' lists untouched.
- `workerFallbackEnabled` and `workerFallbackMode` remain scope-level shared settings (whether fallback is enabled and whether it is manual or automatic). Switching presets changes only the fallback models, never the enablement or trigger policy.
- Presets written before fork.2 without `defaultFallbackRoutes` inherit the owning scope's current `workerFallbackRoutes` during normalization; an explicit `[]` means no default fallback models. Legacy data is materialized into independent lists when presets are next saved. An empty or unknown active id uses the flat `workerFallbackRoutes`. A legacy flat-only scope edits its flat list without creating a named library merely for a fallback edit.
- Session freezing and clear cover default fallback lists too. Global updates to a preset's models do not rewrite a frozen session copy; clearing the snapshot restores the latest global active preset and its default fallback models.

Related fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `scenarioRoutingPresets` | `[]` | `{ id, name, entries, defaultFallbackRoutes? }[]`; each entry has v2 row fields and normalized presets own independent default fallback lists |
| `scenarioRoutingActivePreset` | `""` | Active preset id; empty/unknown selects the flat fallback |
| `scenarioRoutingEntries` | `[]` | Legacy flat list and fallback; named switches also write the effective complete rows here |
| `scenarioRoutingEnabled` | `false` | Upstream compatibility summary; inherited for old rows and recomputed from the effective table on writes |
| `workerFallbackRoutes` | `[]` | Effective default fallback model chain; comes from the active preset's `defaultFallbackRoutes` when named routing is active, otherwise from the flat value |
| `workerFallbackEnabled` / `workerFallbackMode` | `false` / `manual` | Shared scope-level fallback switch and trigger mode; unchanged by preset switching |

## 2. Dispatch mode is an explicit per-conversation switch

- New sessions start with dispatch off. `enabled` remains as a deprecated global compatibility field with schema default `false`; production never reads it to decide dispatch. Even an old profile or manual configuration with `enabled: true` cannot enable a session. The global plugin page does not render that switch.
- The conversation's **Dispatch mode** switch calls only the session Remote `setDispatch(sessionId, enabled, expectedRevision)`. It affects just that root; children of the root follow it. Other roots keep their own choices, and new roots start off.
- Dispatch is separate from the settings snapshot. Enabling session-only settings does not opt into dispatch; saving other fields freezes the current dispatch choice in `dispatchEnabled`. Clearing a snapshot removes only syncable settings. If a local dispatch record exists, it writes back a minimal `{ config: {}, dispatchEnabled, revision, updatedAt }`, so the dispatch switch survives.
- Old records without `dispatchEnabled` default off; an old snapshot's copied `enabled: true` is ignored. The old `setConfig({ enabled: boolean })` shorthand maps to a dispatch write. A complete snapshot carrying other fields strips `enabled` and keeps the current dispatch value. Failed or cancelled writes keep the last confirmed value and return an error; the UI reports that attempt beside the switch without polluting the whitelist error area.
- The session Remote adds `orchestratorSession/setDispatch`. `state.enabled` still means session-only settings are active; `state.config.enabled` is the effective dispatch switch.

## Verification and attribution

`test/fork-features.test.mjs` covers strict preset formats, default fallback validation/inheritance/switching/session freezing, v2 row/fallback preservation, summaries and prompts, global/session clear, dispatch default off, CAS and Remote descriptors. `test/client.test.mjs` adds the workbench toolbar, default-fallback editor tied to the active preset, fallback rollback, explicit rename, inline creation, two-click deletion, quick switching, local dispatch error isolation and global snapshot coverage. Existing upstream regressions change only where the requested behavior differs: legacy assembly fixtures explicitly re-enable historic defaults through the test-only `setSessionDispatchResolverForTests`; the new pure-default tests never register it.

Run `npm test` (`node --test`) from the repository root with Node.js >= 22. On the current local Node version the complete suite skips two cases provided only by the native runner; the rest should pass. Automated client tests exercise the component tree and state flows, not pixel rendering; see the final delivery notes for the extent of live GUI verification.

Upstream authors, copyright and core design remain in `LICENSE`, `package.json` and the original README. This fork does not alter upstream model, delegation, worktree or supervision execution paths.
