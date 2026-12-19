import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSessionTools, createSessionToolsDescriptors,
} from '../lib/session-tools.js'
import { encodeRecordKey } from '../lib/state-store.js'
import {
  MAX_SCENARIO_ROUTING_PRESETS,
  formatScenarioRoutingPrompt,
  materializeScenarioRoutingEntries,
  normalizeScenarioRoutingPresets,
  parseScenarioRoutingPresets,
  resolveDefaultFallbackRoutes,
  resolveScenarioRoutingEntries,
  sanitizeScenarioRoutingPresets,
} from '../lib/workspace-model-routing.js'

const route = (model) => ({ scenario: '代码审查', provider: 'provider-' + model, model })
const preset = (id, name, model) => ({ id, name, entries: [route(model)] })
const enabled = (entry) => ({ ...entry, enabled: true })

/** Minimal durable table fixture for the session-tools domain. */
function memoryFacility(rows = new Map()) {
  return {
    rows,
    async open(spec) {
      return {
        table() {
          return {
            entries: () => rows.entries(),
            async put(key, value) { rows.set(key, spec.tables.session_allowed_tools.valueSchema.parse(structuredClone(value))) },
            async delete(key) { return rows.delete(key) },
          }
        },
        async close() {},
      }
    },
  }
}

test('scenario routing presets validate identity, bounds and entries, and skip damaged stored presets', () => {
  const first = preset(' daily ', ' 日常工作 ', 'a')
  const second = preset('backup', '额度备用', 'b')
  assert.deepEqual(parseScenarioRoutingPresets([first, second]), [
    { id: 'daily', name: '日常工作', entries: [route('a')] },
    { id: 'backup', name: '额度备用', entries: [route('b')] },
  ])
  for (const input of [
    null, {}, [null], [{ ...first, entries: null }],
    [{ id: ' ', name: 'x', entries: [] }], [{ id: 'x', name: ' ', entries: [] }],
    [{ id: 'x', name: 'x', entries: [], extra: true }],
    [{ id: 'x', name: 'x', entries: [{ scenario: 'a', provider: 'p', model: '' }] }],
    [first, { ...second, id: 'daily' }],
    Array.from({ length: MAX_SCENARIO_ROUTING_PRESETS + 1 }, (_, i) => preset('p' + i, 'P' + i, 'm')),
  ]) assert.throws(() => parseScenarioRoutingPresets(input), TypeError)
  assert.deepEqual(sanitizeScenarioRoutingPresets([
    null, first, { ...second, entries: [{ scenario: 'bad' }] }, { ...first, name: 'duplicate' }, second,
  ]), [{ id: 'daily', name: '日常工作', entries: [route('a')] }, { id: 'backup', name: '额度备用', entries: [route('b')] }])
})

test('v2 per-entry switches and fallback chains survive normalization and preset resolution', () => {
  const rich = {
    scenario: ' Review ', provider: ' p ', model: ' m ', reasoningEffort: ' HIGH ', agentPreset: ' worker-ptc ',
    enabled: false,
    fallbackRoutes: [{ provider: ' f ', model: ' n ', reasoningEffort: ' low ' }, { provider: 'q', model: 'r' }],
  }
  const raw = { id: ' rich ', name: ' 备用 ', entries: [rich, route('legacy')] }
  const [normalized] = normalizeScenarioRoutingPresets([raw], false)
  assert.deepEqual(normalized, {
    id: 'rich', name: '备用',
    defaultFallbackRoutes: [],
    entries: [
      {
        scenario: 'Review', provider: 'p', model: 'm', reasoningEffort: 'HIGH', agentPreset: 'worker-ptc',
        enabled: false,
        fallbackRoutes: [{ provider: 'f', model: 'n', reasoningEffort: 'low' }, { provider: 'q', model: 'r' }],
      },
      { ...route('legacy'), enabled: false },
    ],
  })
  assert.equal(Object.hasOwn(raw.entries[1], 'enabled'), false, 'normalization must not mutate the caller input')
  assert.deepEqual(materializeScenarioRoutingEntries([route('old')], true), [enabled(route('old'))])
  // Explicit per-entry choices always win over the inherited legacy summary.
  assert.equal(materializeScenarioRoutingEntries([{ ...route('explicit'), enabled: true }], false)[0].enabled, true)
  const matched = resolveScenarioRoutingEntries([route('legacy')], [raw], 'rich')
  assert.deepEqual(matched, [normalized.entries[0], route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], [normalized], 'missing'), [route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], [normalized], 'rich'), normalized.entries)
})

test('the active preset supplies the complete table and falls back to legacy entries', () => {
  const presets = [preset('a', 'A', 'model-a'), preset('b', 'B', 'model-b')]
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], presets, 'b'), [route('model-b')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], presets, 'missing'), [route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], [], 'b'), [route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], null, null), [route('legacy')])
  const empty = { id: 'empty', name: 'Empty', entries: [] }
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], [...presets, empty], 'empty'), [],
    'a matching preset with an empty table stays empty instead of falling back to flat entries')
})

test('effective routing summary and prompt follow the active preset rather than stale flat entries', () => {
  const allTrue = [enabled(route('flat'))]
  const backup = [{ ...route('backup'), enabled: false }]
  const backupController = createSessionTools({ globalConfigFor: () => ({
    enabled: true, scenarioRoutingEnabled: true, scenarioRoutingEntries: allTrue,
    scenarioRoutingPresets: [{ id: 'backup', name: '备用', entries: backup }], scenarioRoutingActivePreset: 'backup',
  }) })
  try {
    const config = backupController.resolveSessionConfig('A')
    assert.equal(config.enabled, false, 'legacy global dispatch never leaks into effective config')
    assert.equal(config.scenarioRoutingEnabled, false)
    assert.deepEqual(config.scenarioRoutingEntries, backup)
    assert.equal(formatScenarioRoutingPrompt({ enabled: config.scenarioRoutingEnabled, entries: config.scenarioRoutingEntries }), '')
  } finally { backupController.close() }

  const daily = [enabled(route('daily'))]
  const dailyController = createSessionTools({ globalConfigFor: () => ({
    enabled: true, scenarioRoutingEnabled: false,
    scenarioRoutingEntries: [{ ...route('flat'), enabled: false }],
    scenarioRoutingPresets: [{ id: 'daily', name: '日常', entries: daily }], scenarioRoutingActivePreset: 'daily',
  }) })
  try {
    const config = dailyController.resolveSessionConfig('A')
    assert.equal(config.enabled, false)
    assert.equal(config.scenarioRoutingEnabled, true)
    assert.deepEqual(config.scenarioRoutingEntries, daily)
    assert.match(formatScenarioRoutingPrompt({ enabled: config.scenarioRoutingEnabled, entries: config.scenarioRoutingEntries }), /provider-daily` \| `daily`/)
  } finally { dailyController.close() }
})

test('named routing presets persist globally, freeze in a session override, and switch back on clear', async (t) => {
  const facility = memoryFacility()
  const daily = preset('daily', '日常', 'model-a')
  const backup = preset('backup', '额度耗尽备用', 'model-b')
  let global = {
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('legacy')],
    scenarioRoutingPresets: [daily, backup], scenarioRoutingActivePreset: 'daily',
  }
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, [enabled(route('model-a'))])
  assert.equal(controller.resolveSessionConfig('A').scenarioRoutingEnabled, true)
  assert.equal(controller.resolveSessionConfig('A').scenarioRoutingActivePreset, 'daily')

  const before = await controller.get('A')
  const saved = await controller.setConfig('A', {
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: backup.entries,
    scenarioRoutingPresets: [daily, backup],
    scenarioRoutingActivePreset: 'backup',
  }, before.revision)
  assert.equal(saved.error, undefined)
  assert.equal(saved.config.scenarioRoutingActivePreset, 'backup')
  assert.deepEqual(saved.config.scenarioRoutingEntries, [enabled(route('model-b'))])
  assert.deepEqual(controller.resolveSessionConfig({ session: { id: 'child', header: { rootSessionId: 'A', delegationDepth: 1 } } }).scenarioRoutingEntries,
    [enabled(route('model-b'))])
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, [enabled(route('model-a'))])
  assert.equal(facility.rows.get(encodeRecordKey('A')).config.scenarioRoutingActivePreset, 'backup')
  assert.equal(facility.rows.get(encodeRecordKey('A')).dispatchEnabled, false)

  // A global library replacement cannot rewrite the frozen session choice.
  const newer = [preset('daily', '日常', 'model-c'), preset('backup', '额度耗尽备用', 'model-d'), preset('third', '第三', 'model-e')]
  global = { ...global, scenarioRoutingPresets: newer, scenarioRoutingActivePreset: 'third' }
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, [enabled(route('model-b'))])
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, [enabled(route('model-e'))])

  // Switching within the session updates its active table atomically.
  const switched = await controller.setConfig('A', {
    scenarioRoutingEntries: daily.entries,
    scenarioRoutingPresets: [daily, backup],
    scenarioRoutingActivePreset: 'daily',
  }, saved.revision)
  assert.equal(switched.config.scenarioRoutingActivePreset, 'daily')
  assert.deepEqual(switched.config.scenarioRoutingEntries, [enabled(route('model-a'))])

  // Clearing the snapshot returns to the latest global preset. The local dispatch
  // choice is independent of snapshot settings and stays in its minimal record.
  const cleared = await controller.clear('A', switched.revision)
  assert.equal(cleared.enabled, false)
  assert.equal(cleared.config.enabled, false)
  assert.equal(cleared.config.scenarioRoutingActivePreset, 'third')
  assert.deepEqual(cleared.config.scenarioRoutingEntries, [enabled(route('model-e'))])
  assert.equal(cleared.config.scenarioRoutingPresets[2].entries[0].enabled, true)
})

test('a session keeps its own preset library, including disabled rows and row-bound fallbacks', async (t) => {
  const facility = memoryFacility()
  const local = {
    id: 'local', name: '本会话备用',
    entries: [{ ...route('local'), enabled: false, fallbackRoutes: [{ provider: 'provider-fallback', model: 'fb' }] }],
  }
  let global = { scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('global')] }
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())
  const before = await controller.get('A')
  const saved = await controller.setConfig('A', {
    scenarioRoutingEnabled: false, scenarioRoutingEntries: local.entries,
    scenarioRoutingPresets: [local], scenarioRoutingActivePreset: 'local',
  }, before.revision)
  assert.equal(saved.error, undefined)
  assert.equal(saved.config.scenarioRoutingEnabled, false)
  assert.deepEqual(saved.config.scenarioRoutingEntries, local.entries)
  assert.equal(saved.config.scenarioRoutingEntries[0].fallbackRoutes[0].model, 'fb')
  global = { scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('changed')] }
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, local.entries)
  const prompt = (id) => {
    const config = controller.resolveSessionConfig(id)
    return formatScenarioRoutingPrompt({ enabled: config.scenarioRoutingEnabled, entries: config.scenarioRoutingEntries })
  }
  assert.equal(prompt('A'), '')
  assert.match(prompt('B'), /provider-changed/)
})

test('partial named-routing overrides inherit their sibling fields while a legacy flat snapshot stays self-contained', async (t) => {
  const facility = memoryFacility()
  const daily = preset('daily', '日常', 'daily-model')
  const backup = preset('backup', '备用', 'backup-model')
  let global = {
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('global-flat')],
    scenarioRoutingPresets: [daily, backup], scenarioRoutingActivePreset: 'daily',
  }
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  // Only an active id: inherit the library and flat fallback, override selection.
  let before = await controller.get('A')
  const selected = await controller.setConfig('A', { scenarioRoutingActivePreset: ' backup ' }, before.revision)
  assert.equal(selected.error, undefined)
  assert.equal(selected.config.scenarioRoutingActivePreset, 'backup')
  assert.deepEqual(selected.config.scenarioRoutingPresets, [
    { ...daily, entries: [enabled(route('daily-model'))], defaultFallbackRoutes: [] },
    { ...backup, entries: [enabled(route('backup-model'))], defaultFallbackRoutes: [] },
  ])
  assert.deepEqual(selected.config.scenarioRoutingEntries, [enabled(route('backup-model'))])
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config, { scenarioRoutingActivePreset: 'backup' })

  // Only a library: inherit the selected id and flat table. Here the new library
  // still contains the global active id, so the new row supplies the effective table.
  global = { ...global, scenarioRoutingActivePreset: 'backup' }
  before = await controller.get('B')
  const library = await controller.setConfig('B', {
    scenarioRoutingPresets: [{ id: 'backup', name: '新备用', entries: [route('new-backup')] }],
  }, before.revision)
  assert.equal(library.error, undefined)
  assert.equal(library.config.scenarioRoutingActivePreset, 'backup')
  assert.deepEqual(library.config.scenarioRoutingEntries, [enabled(route('new-backup'))])
  assert.deepEqual(facility.rows.get(encodeRecordKey('B')).config,
    { scenarioRoutingPresets: [{ id: 'backup', name: '新备用', entries: [route('new-backup')] }] })

  // Only a flat table (the old snapshot shape): do not inject the global library.
  before = await controller.get('C')
  const legacy = await controller.setConfig('C', {
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('own-flat')],
  }, before.revision)
  assert.equal(legacy.error, undefined)
  assert.deepEqual(legacy.config.scenarioRoutingPresets, [])
  assert.equal(legacy.config.scenarioRoutingActivePreset, '')
  assert.deepEqual(legacy.config.scenarioRoutingEntries, [enabled(route('own-flat'))])
  assert.equal(legacy.config.scenarioRoutingEnabled, true)
  global = { ...global, scenarioRoutingEntries: [route('changed-global')],
    scenarioRoutingPresets: [preset('daily', '日常', 'another'), backup], scenarioRoutingActivePreset: 'daily' }
  assert.deepEqual(controller.resolveSessionConfig('C').scenarioRoutingEntries, [enabled(route('own-flat'))])
  assert.deepEqual(controller.resolveSessionConfig('C').scenarioRoutingPresets, [])
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, [enabled(route('backup-model'))],
    'a partial active-id override continues to inherit the live library')
})

test('invalid named preset payloads are rejected without changing the stored session', async (t) => {
  const controller = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => ({ enabled: false }) })
  t.after(() => controller.close())
  const before = await controller.get('A')
  for (const bad of [
    { scenarioRoutingPresets: {} }, { scenarioRoutingActivePreset: 3 },
    { scenarioRoutingPresets: [preset('a', 'A', 'm'), preset('a', 'B', 'n')] },
    { scenarioRoutingPresets: [{ id: 'missing-entries', name: 'Broken' }] },
    { scenarioRoutingPresets: [{ ...preset('x', 'X', 'm'), entries: [{ ...route('m'), enabled: 'yes' }] }] },
    { scenarioRoutingPresets: [{ ...preset('x', 'X', 'm'), defaultFallbackRoutes: null }] },
    { scenarioRoutingPresets: [{ ...preset('x', 'X', 'm'), defaultFallbackRoutes: [{ provider: 'p' }] }] },
    { scenarioRoutingPresets: [{ ...preset('x', 'X', 'm'), defaultFallbackRoutes: Array(17).fill({ provider: 'p', model: 'm' }) }] },
  ]) {
    const result = await controller.setConfig('A', bad, before.revision)
    assert.equal(result.error.code, 'INVALID_ARGUMENT')
  }
  assert.deepEqual(await controller.get('A'), before)
})

test('dispatch mode starts off and is an explicit per-root switch, independent of settings snapshots', async (t) => {
  const facility = memoryFacility()
  let global = { enabled: true, scenarioRoutingEnabled: true, scenarioRoutingPresets: [preset('daily', '日常', 'm')], scenarioRoutingActivePreset: 'daily' }
  const create = () => createSessionTools({ facility, globalConfigFor: () => global })
  const controller = create()
  t.after(() => controller.close())
  let a = await controller.get('A')
  const b = await controller.get('B')
  assert.equal(a.config.enabled, false, 'new sessions default off even with a legacy global true')
  assert.equal(a.enabled, false)
  assert.equal(controller.resolveSessionConfig('A').enabled, false)

  const copied = await controller.setConfig('B', { ...b.config, enabled: true }, b.revision)
  assert.equal(copied.error, undefined)
  assert.equal(copied.enabled, true, 'Only for this session is active')
  assert.equal(copied.config.enabled, false, 'but dispatch remains off')
  assert.equal(controller.resolveSessionConfig('B').enabled, false)

  a = await controller.get('A')
  const opted = await controller.setDispatch('A', true, a.revision)
  assert.equal(opted.error, undefined)
  assert.equal(opted.enabled, false, 'dispatch alone does not enable all session-only settings')
  assert.equal(opted.config.enabled, true)
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('B').enabled, false)
  const child = { session: { id: 'child', header: { rootSessionId: 'A', delegationDepth: 1 } } }
  assert.equal(controller.resolveSessionConfig(child).enabled, true)
  assert.equal(facility.rows.get(encodeRecordKey('A')).dispatchEnabled, true)

  global = { ...global, enabled: false }
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('C').enabled, false)
  global = { ...global, enabled: true }
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('B').enabled, false)
  assert.equal(controller.resolveSessionConfig('C').enabled, false)

  const configured = await controller.setConfig('A', { allowedTools: ['read'], workerAgentPreset: 'reviewer' }, opted.revision)
  assert.equal(configured.enabled, true)
  assert.equal(configured.config.enabled, true)
  assert.deepEqual(configured.config.allowedTools, ['read'])
  global = { ...global, scenarioRoutingActivePreset: 'daily', scenarioRoutingEntries: [route('other')], scenarioRoutingPresets: [preset('daily', '日常', 'changed')] }
  assert.deepEqual(controller.resolveSessionConfig('C').scenarioRoutingEntries, [enabled(route('changed'))])
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, [enabled(route('m'))])

  const cleared = await controller.clear('A', configured.revision)
  assert.equal(cleared.enabled, false, 'session-only scope is gone')
  assert.equal(cleared.config.enabled, true, 'dispatch stays on for A')
  assert.deepEqual(cleared.config.allowedTools, [], 'snapshot whitelist was cleared')
  assert.equal(cleared.config.delegateInheritContextEnabled, false)
  assert.equal(cleared.config.workerAgentPreset, '')
  assert.equal(facility.rows.get(encodeRecordKey('A')).dispatchEnabled, true)

  const disabled = await controller.setDispatch('A', false, cleared.revision)
  assert.equal(disabled.config.enabled, false)
  assert.equal(controller.resolveSessionConfig('A').enabled, false)
  await controller.close()
  const reopened = create()
  t.after(() => reopened.close())
  assert.equal((await reopened.get('A')).config.enabled, false)
  assert.equal((await reopened.get('B')).config.enabled, false)
})

test('setDispatch requires a boolean and uses the same compare-and-swap revision', async (t) => {
  const controller = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => ({ enabled: true }) })
  t.after(() => controller.close())
  const before = await controller.get('A')
  assert.equal(before.config.enabled, false, 'a legacy default never seeds an untoggled session')
  for (const invalid of [1, 'true', null, undefined]) {
    assert.equal((await controller.setDispatch('A', invalid, before.revision)).error.code, 'INVALID_ARGUMENT')
  }
  assert.equal((await controller.setDispatch('A', false, before.revision + 1)).error.code, 'REVISION_CONFLICT')
  const off = await controller.setDispatch('A', false, before.revision)
  assert.equal(off.config.enabled, false)
  assert.equal(controller.resolveSessionConfig('A').enabled, false)
  assert.equal(controller.resolveSessionConfig('untouched').enabled, false)
  assert.equal((await controller.setDispatch('A', true, before.revision)).error.code, 'REVISION_CONFLICT')
})

test('the dispatch Remote descriptor is strict and exposed beside the other session methods', () => {
  const descriptors = createSessionToolsDescriptors()
  assert.deepEqual(descriptors.map(({ method }) => method), [
    'get', 'set', 'setConfig', 'setDispatch', 'clear', 'getWorkspaceRouting', 'setWorkspaceRouting',
    'getToolCatalog', 'getSessionGovernance',
  ])
  const descriptor = descriptors.find(({ method }) => method === 'setDispatch')
  assert.deepEqual(descriptor.parameters.map(({ name }) => name), ['sessionId', 'enabled', 'expectedRevision'])
  assert.equal(descriptor.parameters[1].codec.typeSymbol, 'OrchestratorDispatchEnabled')
  const parseEnabled = descriptor.parameters[1].codec.create().parse
  assert.equal(parseEnabled(true), true)
  assert.equal(parseEnabled(false), false)
  for (const invalid of [1, 'true', null, undefined, {}]) assert.throws(() => parseEnabled(invalid), TypeError)
})

test('each preset validates its own default fallback models and legacy presets inherit the scope chain once', () => {
  const flat = [{ provider: 'flat', model: 'flat-fallback' }]
  const rich = { id: ' rich ', name: ' 应急 ', entries: [route('m')], defaultFallbackRoutes: [
    { provider: ' backup ', model: ' first ', reasoningEffort: ' low ' },
    { provider: 'backup', model: 'second', reasoningEffort: 'OFF' },
  ] }
  assert.deepEqual(parseScenarioRoutingPresets([rich]), [{
    id: 'rich', name: '应急', entries: [route('m')],
    defaultFallbackRoutes: [{ provider: 'backup', model: 'first', reasoningEffort: 'low' }, { provider: 'backup', model: 'second' }],
  }])
  // The field is optional for stored data written by earlier forks.
  assert.deepEqual(parseScenarioRoutingPresets([preset('old', '旧预设', 'm')]), [preset('old', '旧预设', 'm')])
  for (const bad of [
    { ...preset('bad', 'Bad', 'm'), defaultFallbackRoutes: {} },
    { ...preset('bad', 'Bad', 'm'), defaultFallbackRoutes: null },
    { ...preset('bad', 'Bad', 'm'), defaultFallbackRoutes: [{ provider: 'p' }] },
    { ...preset('bad', 'Bad', 'm'), defaultFallbackRoutes: Array.from({ length: 17 }, () => flat[0]) },
    { ...preset('bad', 'Bad', 'm'), defaultFallbackModels: flat },
  ]) assert.throws(() => parseScenarioRoutingPresets([bad]), TypeError)

  const raw = [
    preset('legacy', '旧预设', 'm'),
    { ...preset('explicit-none', '明确不回退', 'm'), defaultFallbackRoutes: [] },
    { ...preset('own', '独立回退', 'm'), defaultFallbackRoutes: [{ provider: 'own', model: 'first' }] },
  ]
  const normalized = normalizeScenarioRoutingPresets(raw, true, flat)
  assert.deepEqual(normalized.map(({ id, defaultFallbackRoutes }) => [id, defaultFallbackRoutes]), [
    ['legacy', flat],
    ['explicit-none', []],
    ['own', [{ provider: 'own', model: 'first' }]],
  ])
  assert.equal(Object.hasOwn(raw[0], 'defaultFallbackRoutes'), false, 'normalization never mutates stored input')
  assert.deepEqual(resolveDefaultFallbackRoutes(flat, [preset('legacy', '旧', 'm')], 'legacy'), flat)
  assert.deepEqual(resolveDefaultFallbackRoutes(flat, normalized, 'legacy'), flat)
  assert.deepEqual(resolveDefaultFallbackRoutes(flat, normalized, 'explicit-none'), [])
  assert.deepEqual(resolveDefaultFallbackRoutes(flat, normalized, 'own'), [{ provider: 'own', model: 'first' }])
  assert.deepEqual(resolveDefaultFallbackRoutes(flat, normalized, 'missing'), flat)
  normalized[0].defaultFallbackRoutes[0].model = 'mutated'
  assert.equal(flat[0].model, 'flat-fallback', 'normalized preset chains are independent copies')
  assert.equal(normalized[1].defaultFallbackRoutes.length, 0)
  // The active preset changes only the model chain, never the shared policy switches.
  const config = createSessionTools({ globalConfigFor: () => ({
    workerFallbackEnabled: true, workerFallbackMode: 'auto', workerFallbackRoutes: flat,
    scenarioRoutingPresets: normalized, scenarioRoutingActivePreset: 'own',
  }) }).resolveSessionConfig('A')
  assert.deepEqual(config.workerFallbackRoutes, [{ provider: 'own', model: 'first' }])
  assert.equal(config.workerFallbackEnabled, true)
  assert.equal(config.workerFallbackMode, 'auto')
})

test('the active preset supplies default fallback models globally, per session, and across clear', async (t) => {
  const facility = memoryFacility()
  const flat = [{ provider: 'flat', model: 'flat-first' }]
  const daily = preset('daily', '日常', 'daily-model') // pre-fork.2 shape: inherits the scope chain
  const backup = {
    ...preset('backup', '备用', 'backup-model'),
    defaultFallbackRoutes: [
      { provider: 'backup', model: 'first' },
      { provider: 'backup', model: 'second', reasoningEffort: 'high' },
    ],
  }
  const explicitNone = { ...preset('none', '不回退', 'own-model'), defaultFallbackRoutes: [] }
  const library = [daily, backup, explicitNone]
  let global = {
    workerFallbackEnabled: true, workerFallbackMode: 'auto', workerFallbackRoutes: flat,
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [route('global-flat')],
    scenarioRoutingPresets: library, scenarioRoutingActivePreset: 'daily',
  }
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  // A raw old preset inherits the current flat chain; changing that chain is visible
  // until the preset is saved with an explicit list.
  let config = controller.resolveSessionConfig('A')
  assert.deepEqual(config.workerFallbackRoutes, flat)
  assert.equal(config.workerFallbackEnabled, true)
  assert.equal(config.workerFallbackMode, 'auto')
  global = { ...global, workerFallbackRoutes: [{ provider: 'flat', model: 'flat-second' }] }
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes,
    [{ provider: 'flat', model: 'flat-second' }])
  global = { ...global, scenarioRoutingActivePreset: 'backup' }
  config = controller.resolveSessionConfig('A')
  assert.deepEqual(config.workerFallbackRoutes, backup.defaultFallbackRoutes)
  assert.equal(config.workerFallbackEnabled, true, 'preset switching keeps the shared fallback switch')
  assert.equal(config.workerFallbackMode, 'auto')
  global = { ...global, scenarioRoutingActivePreset: 'none' }
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes, [])
  global = { ...global, scenarioRoutingActivePreset: 'unknown' }
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes, [{ provider: 'flat', model: 'flat-second' }])
  global = { ...global, scenarioRoutingActivePreset: 'backup', workerFallbackRoutes: flat }

  // A complete session snapshot freezes both the library and its active fallback list.
  let before = await controller.get('A')
  const saved = await controller.setConfig('A', {
    workerFallbackRoutes: backup.defaultFallbackRoutes,
    scenarioRoutingEnabled: true, scenarioRoutingEntries: backup.entries,
    scenarioRoutingPresets: library, scenarioRoutingActivePreset: 'backup',
  }, before.revision)
  assert.equal(saved.error, undefined)
  assert.deepEqual(saved.config.workerFallbackRoutes, backup.defaultFallbackRoutes)
  assert.deepEqual(saved.config.scenarioRoutingEntries, [enabled(route('backup-model'))])
  assert.equal(saved.config.workerFallbackEnabled, true)
  assert.equal(saved.config.workerFallbackMode, 'auto')
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config.workerFallbackRoutes, backup.defaultFallbackRoutes)
  assert.deepEqual(controller.resolveSessionConfig('B').workerFallbackRoutes, backup.defaultFallbackRoutes)

  // Editing the global chain/library does not change the frozen session.
  global = { ...global, workerFallbackRoutes: [{ provider: 'flat', model: 'changed' }],
    scenarioRoutingPresets: [daily, { ...backup, defaultFallbackRoutes: [{ provider: 'other', model: 'other' }] }, explicitNone],
    scenarioRoutingActivePreset: 'backup' }
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes, backup.defaultFallbackRoutes)
  assert.deepEqual(controller.resolveSessionConfig('B').workerFallbackRoutes, [{ provider: 'other', model: 'other' }])

  // A session-only active id patch inherits the live library and picks its fallback list.
  before = await controller.get('C')
  const selected = await controller.setConfig('C', { scenarioRoutingActivePreset: 'backup' }, before.revision)
  assert.equal(selected.error, undefined)
  assert.deepEqual(selected.config.workerFallbackRoutes, [{ provider: 'other', model: 'other' }])
  assert.deepEqual(facility.rows.get(encodeRecordKey('C')).config, { scenarioRoutingActivePreset: 'backup' })

  // Switching the session to "no default fallback" updates the routing table and
  // fallback list in the same revision; clearing restores the latest global preset.
  const switched = await controller.setConfig('A', {
    workerFallbackRoutes: [], scenarioRoutingEntries: explicitNone.entries,
    scenarioRoutingPresets: library, scenarioRoutingActivePreset: 'none',
  }, saved.revision)
  assert.equal(switched.error, undefined)
  assert.deepEqual(switched.config.workerFallbackRoutes, [])
  assert.deepEqual(switched.config.scenarioRoutingEntries, [enabled(route('own-model'))])
  const cleared = await controller.clear('A', switched.revision)
  assert.deepEqual(cleared.config.workerFallbackRoutes, [{ provider: 'other', model: 'other' }])
  assert.equal(cleared.config.scenarioRoutingActivePreset, 'backup')
})
