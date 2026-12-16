import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSessionTools, createSessionToolsDescriptors,
} from '../lib/session-tools.js'
import { encodeRecordKey } from '../lib/state-store.js'
import {
  MAX_SCENARIO_ROUTING_PRESETS,
  parseScenarioRoutingPresets,
  resolveScenarioRoutingEntries,
  sanitizeScenarioRoutingPresets,
} from '../lib/workspace-model-routing.js'

const route = (model) => ({ scenario: '代码审查', provider: 'provider-' + model, model })
const preset = (id, name, model) => ({ id, name, entries: [route(model)] })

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

test('the active preset supplies the complete table and falls back to legacy entries', () => {
  const presets = [preset('a', 'A', 'model-a'), preset('b', 'B', 'model-b')]
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], presets, 'b'), [route('model-b')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], presets, 'missing'), [route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], [], 'b'), [route('legacy')])
  assert.deepEqual(resolveScenarioRoutingEntries([route('legacy')], null, null), [route('legacy')])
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

  // Existing flat tables remain valid; adding presets starts with the configured active id.
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, [route('model-a')])
  assert.equal(controller.resolveSessionConfig('A').scenarioRoutingActivePreset, 'daily')

  // Saving the session's own preset library freezes both presets and maps A to the backup.
  const before = await controller.get('A')
  const saved = await controller.setConfig('A', {
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: backup.entries,
    scenarioRoutingPresets: [daily, backup],
    scenarioRoutingActivePreset: 'backup',
  }, before.revision)
  assert.equal(saved.error, undefined)
  assert.equal(saved.config.scenarioRoutingActivePreset, 'backup')
  assert.deepEqual(saved.config.scenarioRoutingEntries, backup.entries)
  assert.deepEqual(controller.resolveSessionConfig({ session: { id: 'child', header: { rootSessionId: 'A', delegationDepth: 1 } } }).scenarioRoutingEntries, backup.entries)
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, [route('model-a')])
  assert.equal(facility.rows.get(encodeRecordKey('A')).config.scenarioRoutingActivePreset, 'backup')

  // A global switch, including a new model table, cannot rewrite the frozen session choice.
  const newer = [preset('daily', '日常', 'model-c'), preset('backup', '额度耗尽备用', 'model-d'), preset('third', '第三', 'model-e')]
  global = { ...global, scenarioRoutingPresets: newer, scenarioRoutingActivePreset: 'third' }
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, backup.entries)
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, newer[2].entries)

  // Switching within the session updates its active table atomically.
  const switched = await controller.setConfig('A', {
    scenarioRoutingEntries: daily.entries,
    scenarioRoutingPresets: [daily, backup],
    scenarioRoutingActivePreset: 'daily',
  }, saved.revision)
  assert.equal(switched.config.scenarioRoutingActivePreset, 'daily')
  assert.deepEqual(switched.config.scenarioRoutingEntries, daily.entries)

  // Clearing the session-only scope returns to the latest global preset and its table.
  const cleared = await controller.clear('A', switched.revision)
  assert.equal(cleared.config.scenarioRoutingActivePreset, 'third')
  assert.deepEqual(cleared.config.scenarioRoutingEntries, newer[2].entries)
  assert.deepEqual(cleared.config.scenarioRoutingPresets, newer)
})

test('invalid named preset payloads are rejected without changing the stored session', async (t) => {
  const controller = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => ({ enabled: false }) })
  t.after(() => controller.close())
  const before = await controller.get('A')
  for (const bad of [
    { scenarioRoutingPresets: {} }, { scenarioRoutingActivePreset: 3 },
    { scenarioRoutingPresets: [preset('a', 'A', 'm'), preset('a', 'B', 'n')] },
  ]) {
    const result = await controller.setConfig('A', bad, before.revision)
    assert.equal(result.error.code, 'INVALID_ARGUMENT')
  }
  assert.deepEqual(await controller.get('A'), before)
})

test('dispatch mode starts off and is an explicit per-root switch, independent of settings snapshots', async (t) => {
  const facility = memoryFacility()
  // Even a legacy global enabled:true must not opt any conversation in.
  let global = { enabled: true, scenarioRoutingEnabled: true, scenarioRoutingPresets: [preset('daily', '日常', 'm')], scenarioRoutingActivePreset: 'daily' }
  const create = () => createSessionTools({ facility, globalConfigFor: () => global })
  const controller = create()
  t.after(() => controller.close())
  let a = await controller.get('A')
  const b = await controller.get('B')
  assert.equal(a.config.enabled, false, 'new sessions default off even with a legacy global true')
  assert.equal(a.enabled, false)
  assert.equal(controller.resolveSessionConfig('A').enabled, false)

  // A snapshot copied with a legacy enabled=true cannot opt any session in.
  const copied = await controller.setConfig('B', { ...b.config, enabled: true }, b.revision)
  assert.equal(copied.error, undefined)
  assert.equal(copied.enabled, true, 'Only for this session is active')
  assert.equal(copied.config.enabled, false, 'but dispatch remains off')
  assert.equal(controller.resolveSessionConfig('B').enabled, false)

  // Only A's explicit toggle turns A (and its delegated children) on.
  a = await controller.get('A')
  const enabled = await controller.setDispatch('A', true, a.revision)
  assert.equal(enabled.error, undefined)
  assert.equal(enabled.enabled, false, 'dispatch alone does not enable all session-only settings')
  assert.equal(enabled.config.enabled, true)
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('B').enabled, false)
  const child = { session: { id: 'child', header: { rootSessionId: 'A', delegationDepth: 1 } } }
  assert.equal(controller.resolveSessionConfig(child).enabled, true)
  assert.equal(facility.rows.get(encodeRecordKey('A')).dispatchEnabled, true)

  // A global flip never changes A, B, or a fresh C. None of them inherit the legacy value.
  global = { ...global, enabled: false }
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('C').enabled, false)
  global = { ...global, enabled: true }
  assert.equal(controller.resolveSessionConfig('A').enabled, true)
  assert.equal(controller.resolveSessionConfig('B').enabled, false)
  assert.equal(controller.resolveSessionConfig('C').enabled, false)

  // Other session settings still save locally; sessions that never snapshotted them
  // (C) keep inheriting the live global preset choice, while B stays frozen.
  const configured = await controller.setConfig('A', { allowedTools: ['read'], workerAgentPreset: 'reviewer' }, enabled.revision)
  assert.equal(configured.enabled, true)
  assert.equal(configured.config.enabled, true)
  assert.deepEqual(configured.config.allowedTools, ['read'])
  global = { ...global, scenarioRoutingActivePreset: 'daily', scenarioRoutingEntries: [route('other')], scenarioRoutingPresets: [preset('daily', '日常', 'changed')] }
  assert.deepEqual(controller.resolveSessionConfig('C').scenarioRoutingEntries, [route('changed')])
  assert.deepEqual(controller.resolveSessionConfig('B').scenarioRoutingEntries, [route('m')])

  // Clearing "Only for this session" removes snapshot settings but keeps the session's switch.
  const cleared = await controller.clear('A', configured.revision)
  assert.equal(cleared.enabled, false, 'session-only scope is gone')
  assert.equal(cleared.config.enabled, true, 'dispatch stays on for A')
  assert.deepEqual(cleared.config.allowedTools, [], 'snapshot whitelist was cleared')
  assert.equal(cleared.config.delegateInheritContextEnabled, false)
  assert.equal(cleared.config.workerAgentPreset, '')
  assert.equal(facility.rows.get(encodeRecordKey('A')).dispatchEnabled, true)

  // Turning it off is also session-local and durable.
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
  // The legacy global field stays true but never changes the explicit local false.
  assert.equal(controller.resolveSessionConfig('A').enabled, false)
  assert.equal(controller.resolveSessionConfig('untouched').enabled, false)
  assert.equal((await controller.setDispatch('A', true, before.revision)).error.code, 'REVISION_CONFLICT')
})

test('the dispatch Remote descriptor is strict and exposed beside the other session methods', () => {
  const descriptors = createSessionToolsDescriptors()
  assert.deepEqual(descriptors.map(({ method }) => method), [
    'get', 'set', 'setConfig', 'setDispatch', 'clear', 'getWorkspaceRouting', 'setWorkspaceRouting',
  ])
  const descriptor = descriptors.find(({ method }) => method === 'setDispatch')
  assert.deepEqual(descriptor.parameters.map(({ name }) => name), ['sessionId', 'enabled', 'expectedRevision'])
  const parseEnabled = descriptor.parameters[1].codec.create().parse
  assert.equal(parseEnabled(true), true)
  assert.equal(parseEnabled(false), false)
  for (const invalid of [1, 'true', null, undefined, {}]) assert.throws(() => parseEnabled(invalid), TypeError)
})
