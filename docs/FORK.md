# dsh-orchestrator feature fork

This repository is a local feature fork of upstream [`SShiRkiT/dsh-orchestrator`](https://github.com/SShiRkiT/dsh-orchestrator) `1.2.3` (commit `4b6c21a`). Its package version is `1.2.4-fork.1`. It keeps the package name `@sshirkit/dsh-orchestrator` so it can replace the upstream package in a personal DSH profile. It is not an official upstream release and is not published to npm.

## What changed

### Named routing presets and one-click failover

- Each preset stores a complete scenario-to-(model, reasoning effort, Agent Preset) table. Use separate presets for a primary route and quota-exhausted backups.
- A preset selector is always available in the scenario routing summary panel and at the top of the routing workbench. Switching saves the selected id and its complete table; the next delegation uses the new mappings.
- **New preset** copies the current scenario mappings into a new, active preset. Its name is edited inline in the workbench; Enter or blur saves. Presets can be copied again or deleted after an inline second-click confirmation. At least one preset remains.
- Limits: 24 presets, 64 routes per preset, unique trimmed ids, names of 1–64 characters after newline/whitespace normalization.
- Presets follow the existing setting scope. Without "Only for this session" they are shared global settings; with it, the complete library and active id are frozen in the session snapshot. Clearing the snapshot returns to the latest global library and active preset. Both scopes persist presets, active id and effective entries in one configuration write.
- Existing flat `scenarioRoutingEntries` configurations continue to work. A missing/invalid active id or an empty/damaged preset library falls back to that flat table. A malformed individual preset is skipped without breaking valid presets.

Configuration fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `scenarioRoutingPresets` | `[]` | Library of `{ id, name, entries }`; entries use the original route fields. |
| `scenarioRoutingActivePreset` | `""` | Id of the active preset; empty uses the legacy flat table. |
| `scenarioRoutingEntries` | `[]` | Legacy flat table and compatibility fallback; UI writes the active mapping here too. |

Only the active table enters the main-agent prompt; inactive presets are never injected.

### Session-local, manually opted-in dispatch mode

- `enabled` now defaults to `false` in the Config schema.
- The conversation panel's switch reads and writes only the current root conversation through the session Remote. It calls `setDispatch(rootSessionId, enabled, expectedRevision)` and never writes the plugin-wide field. Other conversations and their children are unaffected.
- Toggling it on does not activate the rest of the "Only for this session" snapshot. Turning that snapshot on does not enable dispatch. Clearing the snapshot preserves the conversation's dispatch choice while discarding synchronizable settings such as whitelist, routing and supervision.
- The global plugin detail page no longer offers a dispatch master switch; it explains the session-local rule. Other settings (worker route, Agent Preset, reuse, supervision, whitelist and routing presets) keep their previous global/session-snapshot synchronization.
- Compatibility: `Config.enabled` is kept only so old configurations remain readable. It defaults to false and **never participates in effective resolution**: even setting it to `true` enables no new or running conversation, and the UI neither offers nor writes it. Legacy snapshot `enabled` values are ignored. A record without `dispatchEnabled` and any new conversation default to off; saving other settings never enables dispatch and records local `dispatchEnabled: false` unless an explicit local choice already exists.

### Persistence and Remote API

Session tool records gain an optional top-level boolean `dispatchEnabled`; the existing `config` patch format is unchanged. Legacy four-field records read normally. Clearing a snapshot for a record with `dispatchEnabled` writes a minimal row with `config: {}` to retain the switch. `setConfig({ enabled })` remains as a backward-compatible shorthand for `setDispatch`; `enabled` inside a larger settings snapshot is ignored.

```text
orchestratorSession/setDispatch(sessionId, enabled: boolean, expectedRevision) -> SessionToolsState
```

No new result field is needed: `state.enabled` still means the "Only for this session" snapshot is active, while `state.config.enabled` is the effective dispatch mode for that session.

## Verification

Run from the repository root with Node.js >= 22:

```powershell
$node = 'C:\Users\Deneb\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$files = Get-ChildItem test -File | ForEach-Object FullName
& $node --test @files
```

New host coverage is in `test/fork-features.test.mjs`; new client coverage is in `test/client.test.mjs`. Existing regression tests were updated only where the requested behavior changed.

Some older plugin-assembly fixtures explicitly request the legacy "already enabled" setup through `setSessionDispatchResolverForTests(ctx, resolver)`, which is registered only on those fake test contexts and is never called by production plugin code. `test/fork-features.test.mjs`, `test/session-allowed-tools.test.mjs` and the pure-default Phase 1 regression exercise the real per-session resolution, including that a legacy global `enabled: true` cannot enable any conversation.

Upstream attribution and licensing remain in `LICENSE`, `package.json` and the original README. This fork does not alter the core worker, worktree or supervision execution paths.
